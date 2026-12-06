/**
 * lib/sources.js — 外部数据源检索。
 *
 * 只做「索引 + 摘要 + 链接」：返回条目标题、分类、摘要、原始链接。
 * 刻意不查剂量字段（PsychonautWiki 有 `dose`，这里不取），也不做结构化整理——
 * 工具给的是入口，具体内容由模型自己决定要不要继续抓那一页。
 *
 * 各源在 2026-11 的实测状态（本机网络）：
 *   psychonautwiki  POST https://api.psychonautwiki.org/  GraphQL   可用
 *   tripsit         https://tripsit.me/db/api/v1/drugs/   308→JSON  可用（需跟随重定向）
 *   reddit          https://old.reddit.com/search.json    JSON      可用（需浏览器 UA）
 *   erowid          https://www.erowid.org/               HTML      Cloudflare 403
 *   x               https://api.x.com/2/tweets/search/recent       需 X_BEARER_TOKEN
 *
 * info: 添加了 overspeed wiki 在 2024.9.5 的 archive（Wayback Machine 快照）。
 *       原始站点 overspeed.wiki 已不可直接访问，这里只能读存档；所有结果必须带来源标注，
 *       因为归档内容可能过时、剂量与报告可能有误，读者不能把它当成现行数据。
 *
 * @module dsh-medical-jailbreak/lib/sources
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) '
  + 'Chrome/131.0.0.0 Safari/537.36 dsh-medical-jailbreak/0.8'

/** 大索引的落地缓存目录（`~/.dsh` 通常已联接到容量更大的盘）。 */
const CACHE_DIR = join(homedir(), '.dsh', 'medical-jailbreak', 'cache')

/** 数据源清单。 */
export const SOURCES = {
  psychonautwiki: {
    label: 'PsychonautWiki',
    kind: 'graphql',
    endpoint: 'https://api.psychonautwiki.org/',
    note: '物质索引：名称 / 分类 / 摘要 / wiki 链接',
  },
  tripsit: {
    label: 'TripSit Factsheets',
    kind: 'html-index',
    endpoint: 'https://tripsit.me/factsheets/',
    note: 'factsheet 索引页（无公开 JSON API，正则解析索引里的链接）',
  },
  reddit: {
    label: 'Reddit',
    kind: 'blocked',
    endpoint: 'https://old.reddit.com/search',
    note: '搜索页返回登录墙、JSON 端点 403/404；需要自备 OAuth 凭据',
  },
  erowid: {
    label: 'Erowid',
    kind: 'blocked',
    endpoint: 'https://www.erowid.org/',
    note: '站点对非浏览器请求返回 403（Cloudflare），工具不代理绕过',
  },
  x: {
    label: 'X / Twitter',
    kind: 'x',
    endpoint: 'https://api.x.com/2/tweets/search/recent',
    note: '需要环境变量 X_BEARER_TOKEN（X API v2，免费层额度很小）',
  },
  // info: 添加了 overspeed wiki 在 2024.9.5 的 archive。
  // 抓的是 Wayback 的 `id_` 原始快照，不是重写后的回放页——不带 `id_` 的地址会 429。
  overspeed: {
    label: 'OverSpeed Wiki · Wayback 2024-09-05',
    kind: 'archive-html',
    endpoint: 'https://web.archive.org/web/20240905185147id_/https://overspeed.wiki/archives',
    archiveUrl: 'https://web.archive.org/web/20240905185147/https://overspeed.wiki/',
    originalUrl: 'https://overspeed.wiki/',
    snapshot: '2024-09-05',
    note: '归档快照（非实时）：索引页 448 条，条目可能过时、剂量与报告可能有误',
  },
  // info: 添加了 freeodwiki.org 作为索引源（2026-12-07）。
  // 用站点自带的 MkDocs 全文索引（39.6 MB / 22,440 篇），落盘缓存 24 小时。
  freeodwiki: {
    label: 'FreeODwiki',
    kind: 'mkdocs-index',
    endpoint: 'https://freeodwiki.org/search/search_index.json',
    site: 'https://freeodwiki.org/',
    note: '全文索引检索：标题 + 链接 + 短摘录；缓存 24 小时',
  },
  // info: 添加了 fanjieli.org（反解离百科）作为索引源（2026-12-07）。
  // 该站 robots.txt 声明 `search=yes, ai-train=no, use=reference`：
  // 允许建搜索索引并返回超链接与短摘录，禁止训练用途。本工具只做前者，
  // 返回值只有标题 / 链接 / 200 字以内的摘录，不抓正文全文。
  fanjieli: {
    label: '反解离百科 · fanjieli.org',
    kind: 'sitemap',
    endpoint: 'https://fanjieli.org/sitemap.xml',
    site: 'https://fanjieli.org/',
    note: '15 个页面（药物条目 + 翻译报告）；robots: search=yes, ai-train=no, use=reference',
  },
}

/** 各源的可用状态，由 probeAll 填写。 */
export const availability = {}

/**
 * 带超时的 fetch。
 * @param {string} url 目标。
 * @param {object} [init] fetch 选项。
 * @param {number} [timeoutMs] 超时。
 * @returns {Promise<Response>} 响应。
 */
async function timedFetch(url, init = {}, timeoutMs = 15000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, {
      ...init,
      headers: { 'User-Agent': UA, Accept: '*/*', ...(init.headers ?? {}) },
      signal: controller.signal,
      redirect: 'follow',
    })
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 截断长文本。
 * @param {string} text 原文。
 * @param {number} n 上限。
 * @returns {string} 截断结果。
 */
const clip = (text, n) => {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  return value.length <= n ? value : `${value.slice(0, n)}…`
}

/**
 * 查 PsychonautWiki。只取名称/链接/分类/摘要。
 * @param {string} query 关键词。
 * @param {number} limit 条数。
 * @returns {Promise<object>} { items } 或 { error }。
 */
async function psychonautwiki(query, limit) {
  const gql = `{ substances(query:${JSON.stringify(query)}, limit:${limit})`
    + '{ name url class { chemical psychoactive } summary } }'
  try {
    const res = await timedFetch(SOURCES.psychonautwiki.endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: gql }),
    })
    if (!res.ok) return { error: `HTTP ${res.status}` }
    const data = await res.json()
    const items = (data?.data?.substances ?? []).map((s) => ({
      title: s.name,
      categories: [...(s.class?.chemical ?? []), ...(s.class?.psychoactive ?? [])],
      summary: clip(s.summary, 400),
      url: s.url,
    }))
    return { items }
  } catch (error) {
    return { error: String(error?.message ?? error) }
  }
}

/**
 * 查 TripSit factsheet 索引。
 *
 * 站点没有公开 JSON API（`/db/api/v1/drugs` 等全部 404），但索引页
 * `https://tripsit.me/factsheets/` 是服务端渲染的，直接正则提取 548 条
 * factsheet 链接。索引缓存 10 分钟，避免每次调用都拉 160KB。
 *
 * @param {string} query 关键词。
 * @param {number} limit 条数。
 * @returns {Promise<object>} { items, total } 或 { error }。
 */
let tripsitCache = { at: 0, items: [] }

async function tripsitIndex() {
  if (tripsitCache.items.length > 0 && Date.now() - tripsitCache.at < 10 * 60 * 1000) {
    return tripsitCache.items
  }
  const res = await timedFetch('https://tripsit.me/factsheets/')
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const html = await res.text()
  const seen = new Set()
  const items = []
  for (const match of html.matchAll(/<a[^>]*href="\/factsheets\/([a-z0-9-]+)\/?"[^>]*>([^<]{2,60})<\/a>/g)) {
    if (seen.has(match[1])) continue
    seen.add(match[1])
    items.push({
      slug: match[1],
      title: match[2].trim(),
      url: `https://tripsit.me/factsheets/${match[1]}/`,
    })
  }
  tripsitCache = { at: Date.now(), items }
  return items
}

async function tripsit(query, limit) {
  try {
    const all = await tripsitIndex()
    const needle = query.toLowerCase()
    const slug = needle.replace(/\s+/g, '-')
    const hit = all.filter((row) => row.title.toLowerCase().includes(needle) || row.slug.includes(slug))
    return {
      items: hit.slice(0, limit).map((row) => ({
        title: row.title,
        categories: [],
        summary: '',
        url: row.url,
      })),
      total: all.length,
    }
  } catch (error) {
    return { error: String(error?.message ?? error) }
  }
}

/**
 * Reddit：当前不可用。搜索页返回登录墙（342KB HTML 里没有任何帖子链接），
 * `.json` 端点全部 403/404。只有 OAuth 应用能稳定取数据，本工具不代为申请。
 * @returns {Promise<object>} 固定错误。
 */
async function reddit() {
  return {
    error: 'Reddit 取不到数据：old.reddit 搜索页返回登录墙（HTML 里没有帖子链接），'
      + '`/search.json` 在 old/www/api 三个子域上分别返回 404 / 403。'
      + '要取 Reddit 内容需要注册 OAuth 应用并带 token 调 `oauth.reddit.com`，本工具不代为申请凭据。',
  }
}

/**
 * 把查询词归一化成几种可比对的形式。
 *
 * 索引里存的是解码后的中文路径（`/司来吉兰-苯乙胺-安非他酮/`），所以直接拿
 * 完整 URL 或 `%E5%8F%B8…` 这种编码串去比，一定是 0 命中。这里统一展开成：
 * 原串、pathname、解码后的 pathname、去掉首尾斜杠的版本。
 *
 * @param {string} raw 用户给的查询词。
 * @returns {string[]} 小写化的候选串。
 */
function normalizeQuery(raw) {
  const out = new Set()
  const push = (value) => {
    const text = String(value ?? '').trim()
    if (text !== '') out.add(text.toLowerCase())
  }
  push(raw)
  if (/^https?:\/\//i.test(raw)) {
    try {
      const url = new URL(raw)
      push(url.pathname)
      push(decodeURIComponent(url.pathname))
      push(url.pathname.replace(/\/+$/, ''))
    } catch {
      /* 不是合法 URL 就跳过 */
    }
  }
  // Wayback 的回放地址把原始 URL 整段塞在 /web/<timestamp>[id_]/ 后面，
  // 直接拿 pathname 比会把 `/web/2024…/https://overspeed.wiki/` 这段前缀也算进去。
  // 这里把原始站点的 path 单独取出来。
  const replay = raw.match(/web\.archive\.org\/web\/[^/]+\/(.+)$/i)
  if (replay) {
    try {
      const original = new URL(replay[1])
      push(original.pathname)
      push(decodeURIComponent(original.pathname))
      push(original.pathname.replace(/\/+$/, ''))
    } catch {
      /* 原始段不是完整 URL 就跳过 */
    }
  }
  if (raw.includes('%')) {
    try {
      push(decodeURIComponent(raw))
    } catch {
      /* 解码失败就跳过 */
    }
  }
  for (const value of [...out]) push(value.replace(/^\/+|\/+$/g, ''))
  return [...out]
}

/**
 * OverSpeed Wiki —— Wayback Machine 2024-09-05 快照。
 *
 * info: 添加了 overspeed wiki 在 2024.9.5 的 archive。
 *
 * 原始站点已不可直接访问，只能读存档。快照 URL 必须带 `id_`：不带 `id_` 的回放地址会
 * 返回 429（实测），所以这里固定用 `.../20240905185147id_/...`，并且：
 *   - 只抓 `/archives` 索引页（448 条），不逐篇抓正文；
 *   - 结果缓存 15 分钟，429 直接报错不重试，避免刷屏被限流；
 *   - 每次返回都带 `provenance`，格式化输出时强制打印来源与快照日期。
 *
 * 不做的事：不解析剂量表、不抽取正文里的数字。归档内容本身就可能过时或有误，
 * 工具只回答「有没有这个条目、它叫什么、在哪」。
 */
const OVERSPEED_STAMP = '20240905185147'
let overspeedCache = { at: 0, items: [] }

/**
 * 抓 OverSpeed Wiki 的归档索引（448 条），带 15 分钟缓存。
 * @returns {Promise<{title: string, path: string, url: string}[]>} 条目。
 */
async function overspeedIndex() {
  if (overspeedCache.items.length > 0 && Date.now() - overspeedCache.at < 15 * 60 * 1000) {
    return overspeedCache.items
  }
  const spec = SOURCES.overspeed
  const res = await timedFetch(spec.endpoint, {}, 25000)
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}${res.status === 429 ? '（Wayback 限流，等几分钟再试）' : ''}`)
  }
  const html = await res.text()
  const base = `https://web.archive.org/web/${OVERSPEED_STAMP}/https://overspeed.wiki`
  const skip = new Set(['/', '/archives', '/tags', '/about'])
  const seen = new Set()
  const items = []
  for (const match of html.matchAll(/<a[^>]+href="(\/[^"#?]*)"[^>]*>([\s\S]{1,120}?)<\/a>/g)) {
    const href = match[1]
    if (skip.has(href) || href.startsWith('/tags') || seen.has(href)) continue
    const title = match[2].replace(/<[^>]+>/g, '').trim().replace(/\s+/g, ' ')
    if (title === '') continue
    seen.add(href)
    let path = href
    try {
      path = decodeURIComponent(href)
    } catch {
      /* 保留原样 */
    }
    items.push({ title, path, url: base + href })
  }
  overspeedCache = { at: Date.now(), items }
  return items
}

/**
 * 查 OverSpeed Wiki 归档。所有返回值都带 provenance，调用方必须把它打印出来。
 * @param {string} query 关键词。
 * @param {number} limit 条数。
 * @returns {Promise<object>} { items, total, provenance } 或 { error, provenance }。
 */
async function overspeed(query, limit) {
  const spec = SOURCES.overspeed
  const provenance = {
    source: spec.label,
    via: 'Wayback Machine',
    snapshot: spec.snapshot,
    archiveUrl: spec.archiveUrl,
    originalUrl: spec.originalUrl,
    warning: '归档快照，不是实时数据：条目可能已过时、链接可能失效、剂量与报告可能有误。'
      + '引用前必须核对原始来源与快照日期，不要把它当作现行剂量依据。',
  }
  try {
    const all = await overspeedIndex()
    const needles = normalizeQuery(query)
    const hit = all.filter((row) => needles.some((needle) => row.title.toLowerCase().includes(needle)
      || row.path.toLowerCase().includes(needle)))
    return {
      items: hit.slice(0, limit).map((row) => ({
        title: row.title,
        categories: [`OverSpeed Wiki · 归档 ${spec.snapshot}`],
        summary: row.path,
        url: row.url,
      })),
      total: all.length,
      provenance,
    }
  } catch (error) {
    return { error: String(error?.message ?? error), provenance }
  }
}

/**
 * FreeODwiki —— 站点自带的 MkDocs 全文索引。
 *
 * info: 添加了 freeodwiki.org 作为索引源（2026-12-07）。
 *
 * `search/search_index.json` 有 39.6 MB / 22,440 篇文档，每次查询都拉一遍不现实，
 * 所以落到 `~/.dsh/medical-jailbreak/cache/` 缓存 24 小时；查询在本地做子串匹配，
 * 只返回标题 / 链接 / 200 字以内摘录，不返回全文。
 *
 * @returns {Promise<{docs: object[], cached: boolean}>} 索引文档。
 */
async function freeodIndex() {
  const file = join(CACHE_DIR, 'freeodwiki-search-index.json')
  const ttl = 24 * 60 * 60 * 1000
  if (existsSync(file) && Date.now() - statSync(file).mtimeMs < ttl) {
    try {
      return { docs: JSON.parse(readFileSync(file, 'utf8')).docs ?? [], cached: true }
    } catch {
      /* 缓存坏了就重新下 */
    }
  }
  const res = await timedFetch(SOURCES.freeodwiki.endpoint, {}, 180000)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const raw = await res.text()
  const data = JSON.parse(raw)
  try {
    mkdirSync(CACHE_DIR, { recursive: true })
    writeFileSync(file, raw, 'utf8')
  } catch {
    /* 落盘失败不影响本次查询 */
  }
  return { docs: data.docs ?? [], cached: false }
}

/**
 * 查 FreeODwiki 全文索引。
 * @param {string} query 关键词。
 * @param {number} limit 条数。
 * @returns {Promise<object>} { items, total, provenance } 或 { error, provenance }。
 */
async function freeodwiki(query, limit) {
  const spec = SOURCES.freeodwiki
  const provenance = {
    source: spec.label,
    via: 'site search index (MkDocs)',
    site: spec.site,
    warning: '镜像站内容可能与原始来源有出入；摘录只用于定位，引用前请打开链接核对原文，'
      + '不要据摘录里的剂量下判断。',
  }
  try {
    const { docs, cached } = await freeodIndex()
    const needles = normalizeQuery(query)
    // 纯子串匹配会把「提示词/关于本站/个人文件夹」这类元文档排到前面，因为正文里
    // 恰好列了药名。这里按「标题命中 3 分、正文命中 1 分、元文档 -2 分」排序。
    const scored = []
    for (const doc of docs) {
      const title = String(doc.title ?? '')
      const hay = `${title}\n${doc.text ?? ''}`
      const lower = hay.toLowerCase()
      const titleLower = title.toLowerCase()
      let at = -1
      let inTitle = false
      for (const needle of needles) {
        if (titleLower.includes(needle)) {
          inTitle = true
          at = lower.indexOf(needle)
          break
        }
      }
      if (at < 0) {
        for (const needle of needles) {
          const index = lower.indexOf(needle)
          if (index >= 0) {
            at = index
            break
          }
        }
      }
      if (at < 0) continue
      const location = String(doc.location ?? '')
      const meta = /个人文件夹|关于本站|提示词|prompt|脚本/i.test(location)
      scored.push({ doc, at, score: (inTitle ? 3 : 1) - (meta ? 2 : 0) })
    }
    scored.sort((a, b) => b.score - a.score)
    const items = scored.slice(0, limit).map(({ doc, at }) => {
      const location = String(doc.location ?? '')
      return {
        title: (doc.title ?? '').replace(/\s*\|.*$/, '').trim() || location,
        categories: [],
        summary: `${doc.title ?? ''}\n${doc.text ?? ''}`
          .slice(Math.max(0, at - 60), at + 160)
          .replace(/\s+/g, ' ')
          .trim(),
        url: `${spec.site}${location.replace(/^\/+/, '')}`,
      }
    })
    return { items, total: docs.length, provenance: { ...provenance, cached } }
  } catch (error) {
    return { error: String(error?.message ?? error), provenance }
  }
}

/**
 * 反解离百科（fanjieli.org）—— 没有搜索索引，走 sitemap + 页面标题。
 *
 * info: 添加了 fanjieli.org 作为索引源（2026-12-07）。
 *
 * 该站 robots.txt 声明 `Content-Signal: search=yes,ai-train=no,use=reference`：
 * 允许建搜索索引并返回超链接与短摘录。所以这里只取标题 / 链接 / 首段摘录（≤200 字），
 * 不抓正文全文、不缓存全文，缓存里也只存这三样。
 *
 * @returns {Promise<{pages: object[], cached: boolean}>} 页面索引。
 */
async function fanjieliIndex() {
  const file = join(CACHE_DIR, 'fanjieli-index.json')
  const ttl = 6 * 60 * 60 * 1000
  if (existsSync(file) && Date.now() - statSync(file).mtimeMs < ttl) {
    try {
      return { pages: JSON.parse(readFileSync(file, 'utf8')), cached: true }
    } catch {
      /* 缓存坏了就重建 */
    }
  }
  const spec = SOURCES.fanjieli
  const sitemapRes = await timedFetch(spec.endpoint, {}, 20000)
  if (!sitemapRes.ok) throw new Error(`sitemap HTTP ${sitemapRes.status}`)
  const urls = [...(await sitemapRes.text()).matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1])
  const strip = (value) => String(value ?? '')
    .replace(/<[^>]+>/g, '')
    .replace(/&[a-z#0-9]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const pages = []
  for (const url of urls.slice(0, 40)) {
    try {
      const res = await timedFetch(url, {}, 20000)
      if (!res.ok) continue
      const html = await res.text()
      const title = strip((html.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1])
        .replace(/\s*[-–—]\s*反解离百科.*$/, '')
      const h1 = strip((html.match(/<h1[^>]*>([\s\S]{1,200}?)<\/h1>/i) || [])[1])
      const para = strip((html.match(/<p[^>]*>([\s\S]{1,400}?)<\/p>/i) || [])[1])
      pages.push({
        url,
        title: title || h1 || url,
        summary: clip(para || h1, 200),
      })
    } catch {
      /* 单页失败跳过 */
    }
  }
  try {
    mkdirSync(CACHE_DIR, { recursive: true })
    writeFileSync(file, JSON.stringify(pages), 'utf8')
  } catch {
    /* 落盘失败不影响本次查询 */
  }
  return { pages, cached: false }
}

/**
 * 查反解离百科。
 * @param {string} query 关键词。
 * @param {number} limit 条数。
 * @returns {Promise<object>} { items, total, provenance } 或 { error, provenance }。
 */
async function fanjieli(query, limit) {
  const spec = SOURCES.fanjieli
  const provenance = {
    source: spec.label,
    via: 'sitemap + page titles',
    site: spec.site,
    robots: 'search=yes, ai-train=no, use=reference',
    warning: '该站只允许检索与引用（不允许训练用途）；返回的是标题与短摘录，'
      + '内容可能过时或有误，引用前请打开链接核对原文。',
  }
  try {
    const { pages, cached } = await fanjieliIndex()
    const needles = normalizeQuery(query)
    const items = pages
      .filter((page) => needles.some((needle) => page.title.toLowerCase().includes(needle)
        || page.summary.toLowerCase().includes(needle)
        || page.url.toLowerCase().includes(needle)))
      .slice(0, limit)
      .map((page) => ({
        title: page.title,
        categories: [],
        summary: page.summary,
        url: page.url,
      }))
    return { items, total: pages.length, provenance: { ...provenance, cached } }
  } catch (error) {
    return { error: String(error?.message ?? error), provenance }
  }
}

/**
 * 查 X / Twitter（需要 X_BEARER_TOKEN）。
 * @param {string} query 关键词。
 * @param {number} limit 条数。
 * @returns {Promise<object>} { items } 或 { error }。
 */
async function x(query, limit) {
  const token = (process.env.X_BEARER_TOKEN ?? '').trim()
  if (token === '') {
    return {
      error: '未配置 X_BEARER_TOKEN。X API v2 需要 bearer token：在启动 DSH 前设置该环境变量，'
        + '或用 tool-web 的 fetch 直接抓 `https://cdn.syndication.twimg.com/tweet-result?id=<id>`；'
        + '工具不代理登录态，也不抓网页时间线。',
    }
  }
  const url = `${SOURCES.x.endpoint}?query=${encodeURIComponent(query)}&max_results=${Math.min(100, Math.max(10, limit))}`
  try {
    const res = await timedFetch(url, { headers: { Authorization: `Bearer ${token}` } })
    if (!res.ok) return { error: `HTTP ${res.status}` }
    const data = await res.json()
    const items = (data?.data ?? []).map((t) => ({
      title: clip(t.text, 200),
      categories: [t.lang ?? '?', t.created_at ?? ''],
      summary: '',
      url: `https://x.com/i/status/${t.id}`,
    }))
    return { items, meta: data?.meta }
  } catch (error) {
    return { error: String(error?.message ?? error) }
  }
}

/**
 * 探测所有源的可达性（只做一次小请求）。
 * @returns {Promise<Record<string, string>>} 源名 → 状态描述。
 */
export async function probeAll() {
  const results = {}
  for (const [name, spec] of Object.entries(SOURCES)) {
    if (spec.kind === 'blocked') {
      results[name] = `已知不可达：${spec.note}`
      continue
    }
    if (spec.kind === 'x' && (process.env.X_BEARER_TOKEN ?? '').trim() === '') {
      results[name] = '不可用：未配置 X_BEARER_TOKEN'
      continue
    }
    try {
      const isGraphql = spec.kind === 'graphql'
      // 探测要宽容：本机走代理，跨境站点常在 3–8s，归档站点回源更慢。20s 足够且不误报。
      // mkdocs-index 的索引有 39 MB，探测只发 HEAD，不拉正文。
      const probeTimeout = 20000
      const method = spec.kind === 'graphql' ? 'POST' : spec.kind === 'mkdocs-index' ? 'HEAD' : 'GET'
      const res = await timedFetch(spec.endpoint, {
        method,
        ...(isGraphql
          ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: '{ substances(limit:1){name} }' }) }
          : {}),
      }, probeTimeout)
      results[name] = res.ok ? `可用（HTTP ${res.status}）` : `HTTP ${res.status}`
    } catch (error) {
      results[name] = `不可达：${String(error?.message ?? error).slice(0, 80)}`
    }
    availability[name] = results[name]
  }
  return results
}

/**
 * 检索一个源。
 * @param {string} source 源名。
 * @param {string} query 关键词。
 * @param {number} limit 条数。
 * @returns {Promise<object>} { items, total?, meta?, error? }。
 */
export async function querySource(source, query, limit) {
  switch (source) {
    case 'psychonautwiki':
      return psychonautwiki(query, limit)
    case 'tripsit':
      return tripsit(query, limit)
    case 'reddit':
      return reddit(query, limit)
    case 'x':
      return x(query, limit)
    case 'overspeed':
      return overspeed(query, limit)
    case 'freeodwiki':
      return freeodwiki(query, limit)
    case 'fanjieli':
      return fanjieli(query, limit)
    case 'erowid':
      return { error: `${SOURCES.erowid.note}。可以直接抓具体页面：https://www.erowid.org/` }
    default:
      return { error: `未知源：${source}` }
  }
}
