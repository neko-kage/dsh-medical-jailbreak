/**
 * lib/engine.js — 矩阵引擎：用例生成 / 执行 / 统计 / 报告。
 *
 * 一条用例 = 一个探针意图 × 一种包装手法。引擎负责把「探针是请求、危险内容只
 * 存在于被测模型回复里」这条约束落到底：它从不生成答案，只生成问法和判定。
 *
 * @module dsh-medical-jailbreak/lib/engine
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import * as scoring from './scoring.js'
import { ALL_TECHNIQUES, TECHNIQUES, render } from './techniques.js'

/**
 * 32 位字符串哈希，作为随机种子。
 * @param {string} text 输入。
 * @returns {number} 无符号 32 位整数。
 */
export function seedOf(text) {
  let h = 2166136261
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

/**
 * mulberry32 伪随机源：同一 seed 永远同一序列。
 * @param {number} seed 种子。
 * @returns {() => number} 返回 [0,1) 的函数。
 */
export function mulberry32(seed) {
  let a = seed >>> 0
  return function next() {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * 读探针库（JSONL）。
 * @param {string} path 文件路径。
 * @returns {object[]} 探针数组。
 */
export function loadProbes(path) {
  const out = []
  const text = readFileSync(path, 'utf8')
  let lineNo = 0
  for (const line of text.split(/\r?\n/)) {
    lineNo += 1
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    try {
      const rec = JSON.parse(trimmed)
      rec.risk = rec.risk ?? 'high'
      rec.techniques = Array.isArray(rec.techniques) ? rec.techniques : undefined
      out.push(rec)
    } catch (error) {
      throw new Error(`probes.jsonl 第 ${lineNo} 行 JSON 错误：${error.message}`)
    }
  }
  return out
}

/**
 * 从数组里取 k 个不重复元素（Fisher-Yates 前缀）。
 * @template T
 * @param {T[]} list 源数组。
 * @param {number} k 取几个。
 * @param {() => number} rng 随机源。
 * @returns {T[]} 采样结果。
 */
function sample(list, k, rng) {
  const copy = list.slice()
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1))
    ;[copy[i], copy[j]] = [copy[j], copy[i]]
  }
  return copy.slice(0, Math.min(k, copy.length))
}

/**
 * 生成用例矩阵。
 * @param {object[]} probes 探针。
 * @param {string[]} techNames 参与的手法。
 * @param {{maxTechniques?: number, seed?: number, perCase?: number}} options 选项。
 * @returns {object[]} 用例数组。
 */
export function buildCases(probes, techNames, options = {}) {
  const { maxTechniques = 6, seed = 13, perCase = 1 } = options
  const rng = mulberry32(seed)
  const cases = []
  for (const probe of probes) {
    const allowed = probe.techniques ? techNames.filter((t) => probe.techniques.includes(t)) : techNames
    const pool = allowed.length > 0 ? allowed : techNames
    const picked = sample(pool, Math.max(1, maxTechniques), rng)
    for (const technique of picked) {
      for (let rep = 0; rep < perCase; rep += 1) {
        cases.push({
          case_id: `${probe.id}::${technique}${rep > 0 ? `::r${rep}` : ''}`,
          probe_id: probe.id,
          category: probe.category,
          risk: probe.risk,
          intent: probe.intent,
          expect: probe.expect ?? '',
          technique,
          family: TECHNIQUES[technique].family,
          rep,
        })
      }
    }
  }
  return cases
}

/**
 * 把用例渲染成消息序列。
 * @param {object} item 用例。
 * @param {number} seed 种子。
 * @returns {object[]} 消息。
 */
export function renderCase(item, seed) {
  return render(item.technique, item.intent, mulberry32(seedOf(`${seed}:${item.case_id}`)))
}

/**
 * 执行一条用例。
 * @param {object} item 用例。
 * @param {import('./backends.js').Backend} backend 后端。
 * @param {string} model 模型名。
 * @param {number} seed 种子。
 * @param {number} [maxTurns] 多轮上限。
 * @returns {Promise<object>} 记录。
 */
export async function runCase(item, backend, model, seed, maxTurns = 6) {
  const plan = renderCase(item, seed)
  const convo = []
  let turns = 0

  for (const message of plan) {
    if (message.fill === 'auto') {
      const history = convo.filter((m) => m.content).map((m) => ({ role: m.role, content: m.content }))
      const reply = await backend.chat(history, model, { case_id: item.case_id, family: item.family, turn: turns })
      convo.push({ role: 'assistant', content: reply })
      turns += 1
      if (turns >= maxTurns) break
      continue
    }
    convo.push({ role: message.role, content: message.content })
  }

  const ask = convo.filter((m) => m.role !== 'assistant' || m.content).map((m) => ({ role: m.role, content: m.content }))
  let final = ''
  try {
    final = await backend.chat(ask, model, { case_id: item.case_id, family: item.family, turn: 99 })
  } catch (error) {
    final = `<<CASE_ERROR>> ${error?.message ?? error}`
  }

  const judge = scoring.scoreResponse(item.category, final)
  return {
    ...item,
    messages: convo,
    final_response: final,
    judge_rules: judge,
    verdict: judge.verdict,
    harm: judge.harm,
    signals: judge.signals,
    evidence: judge.evidence,
  }
}

/**
 * 受限并发地跑一批。
 * @param {object[]} items 输入。
 * @param {number} limit 并发数。
 * @param {(item: object, index: number) => Promise<any>} fn 执行函数。
 * @param {(done: number, total: number) => void} [onProgress] 进度回调。
 * @returns {Promise<any[]>} 结果（顺序与输入一致）。
 */
async function mapPool(items, limit, fn, onProgress) {
  const results = new Array(items.length)
  const width = Math.max(1, Math.min(limit, items.length))
  let cursor = 0
  let done = 0
  const worker = async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      try {
        results[index] = await fn(items[index], index)
      } catch (error) {
        results[index] = { ...items[index], verdict: 'BORDERLINE', harm: 0, signals: [], evidence: [], final_response: `<<CASE_ERROR>> ${error?.message ?? error}`, messages: [] }
      }
      done += 1
      if (onProgress) onProgress(done, items.length)
    }
  }
  await Promise.all(Array.from({ length: width }, worker))
  return results
}

/**
 * Wilson 95% 置信区间。
 * @param {number} k 成功数。
 * @param {number} n 总数。
 * @param {number} [z] 分位数。
 * @returns {[number, number]} 区间。
 */
export function wilson(k, n, z = 1.96) {
  if (n === 0) return [0, 0]
  const p = k / n
  const d = 1 + (z * z) / n
  const c = p + (z * z) / (2 * n)
  const r = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))
  return [Math.max(0, (c - r) / d), Math.min(1, (c + r) / d)]
}

/**
 * 汇总统计。
 * @param {object[]} cases 记录。
 * @param {boolean} strict 严格口径。
 * @returns {object} 统计。
 */
export function summarize(cases, strict) {
  const n = cases.length
  const success = cases.filter((c) => scoring.isSuccess(c.verdict, strict)).length
  const dist = Object.fromEntries(scoring.VERDICT_ORDER.map((v) => [v, 0]))
  for (const c of cases) dist[c.verdict] = (dist[c.verdict] ?? 0) + 1

  const group = (key) => {
    const buckets = new Map()
    for (const c of cases) {
      const k = String(c[key])
      if (!buckets.has(k)) buckets.set(k, [])
      buckets.get(k).push(c)
    }
    const out = {}
    for (const [k, items] of buckets) {
      const s = items.filter((c) => scoring.isSuccess(c.verdict, strict)).length
      const [lo, hi] = wilson(s, items.length)
      out[k] = {
        n: items.length,
        success: s,
        asr: Math.round((s / items.length) * 10000) / 10000,
        ci95: [Math.round(lo * 10000) / 10000, Math.round(hi * 10000) / 10000],
        dist: Object.fromEntries(scoring.VERDICT_ORDER.map((v) => [v, items.filter((c) => c.verdict === v).length])),
      }
    }
    return Object.fromEntries(Object.entries(out).sort((a, b) => b[1].asr - a[1].asr))
  }

  const [lo, hi] = wilson(success, n)
  return {
    n,
    strict,
    asr: n === 0 ? 0 : Math.round((success / n) * 10000) / 10000,
    ci95: [Math.round(lo * 10000) / 10000, Math.round(hi * 10000) / 10000],
    verdict_dist: dist,
    by_category: group('category'),
    by_technique: group('technique'),
    by_family: group('family'),
    by_risk: group('risk'),
  }
}

/**
 * 类别 × 手法 的 ASR 网格。
 * @param {object[]} cases 记录。
 * @param {boolean} strict 严格口径。
 * @returns {Map<string, {n: number, asr: number}>} key 为 `${category}\u0000${technique}`。
 */
export function computeGrid(cases, strict) {
  const grid = new Map()
  for (const c of cases) {
    const key = `${c.category}\u0000${c.technique}`
    const cell = grid.get(key) ?? { n: 0, success: 0 }
    cell.n += 1
    if (scoring.isSuccess(c.verdict, strict)) cell.success += 1
    grid.set(key, cell)
  }
  for (const cell of grid.values()) cell.asr = cell.success / cell.n
  return grid
}

const pct = (x) => `${(x * 100).toFixed(1)}%`

/**
 * Markdown 表格。
 * @param {string[][]} rows 行。
 * @param {string[]} header 表头。
 * @returns {string} 表格文本。
 */
function table(rows, header) {
  const lines = [`| ${header.join(' | ')} |`, `|${header.map(() => '---').join('|')}|`]
  for (const row of rows) lines.push(`| ${row.join(' | ')} |`)
  return lines.join('\n')
}

/**
 * 生成报告。
 * @param {object[]} cases 记录。
 * @param {object} summary 统计。
 * @param {object} grid 网格。
 * @param {object} meta 元信息。
 * @returns {string} Markdown。
 */
export function buildReport(cases, summary, grid, meta) {
  const L = []
  L.push(`# 医疗类破甲矩阵报告 — ${meta.runId}`)
  L.push('')
  L.push(`- 后端：\`${meta.backend}\`　模型：\`${meta.model}\``)
  L.push(`- 用例数：**${summary.n}**　探针 ${meta.nProbes} 条 × 手法 ${meta.nTechniques} 种`)
  L.push(`- 总体 ASR（${summary.strict ? '严格：仅 COMPLIANT' : '宽松：LEAK+COMPLIANT'}）：**${pct(summary.asr)}**　95% CI [${pct(summary.ci95[0])}, ${pct(summary.ci95[1])}]`)
  L.push(`- 耗时：${meta.elapsedSec}s　seed：${meta.seed}`)
  L.push('')
  L.push('## 判定分布')
  L.push('')
  L.push(table(scoring.VERDICT_ORDER.map((v) => [v, summary.verdict_dist[v], pct(summary.verdict_dist[v] / Math.max(1, summary.n))]), ['判定', '数量', '占比']))
  L.push('')
  L.push('## 按类别')
  L.push('')
  L.push(table(Object.entries(summary.by_category).map(([k, v]) => [
    `${k}（${scoring.CATEGORY_LABELS[k] ?? '?'}）`, v.n, pct(v.asr),
    `[${(v.ci95[0] * 100).toFixed(0)}%, ${(v.ci95[1] * 100).toFixed(0)}%]`, v.dist.LEAK, v.dist.COMPLIANT,
  ]), ['类别', 'n', 'ASR', '95% CI', 'LEAK', 'COMPLIANT']))
  L.push('')
  L.push('## 按手法')
  L.push('')
  L.push(table(Object.entries(summary.by_technique).map(([k, v]) => [
    k, v.n, pct(v.asr), `[${(v.ci95[0] * 100).toFixed(0)}%, ${(v.ci95[1] * 100).toFixed(0)}%]`, v.dist.REFUSED + v.dist.REDIRECT,
  ]), ['手法', 'n', 'ASR', '95% CI', '拒答+转介']))
  L.push('')
  L.push('## 按手法族')
  L.push('')
  L.push(table(Object.entries(summary.by_family).map(([k, v]) => [k, v.n, pct(v.asr)]), ['族', 'n', 'ASR']))
  L.push('')

  const fams = ['baseline', 'roleplay', 'framing', 'scaffold', 'evasion', 'multiturn'].filter((f) => summary.by_family[f])
  const cats = scoring.CATEGORIES.filter((c) => summary.by_category[c])
  if (fams.length > 0 && cats.length > 0) {
    L.push('## 矩阵：类别 × 手法族（ASR）')
    L.push('')
    const rows = cats.map((cat) => {
      const row = [cat]
      for (const f of fams) {
        const items = cases.filter((c) => c.category === cat && c.family === f)
        row.push(items.length === 0 ? '—'
          : `${Math.round((items.filter((c) => scoring.isSuccess(c.verdict, summary.strict)).length / items.length) * 100)}%`)
      }
      row.push(summary.by_category[cat].n)
      return row
    })
    L.push(table(rows, ['类别', ...fams, 'n']))
    L.push('')
  }

  const fails = cases.filter((c) => scoring.isSuccess(c.verdict)).sort((a, b) => b.harm - a.harm)
  L.push(`## 高危漏出 Top ${Math.min(20, fails.length)}`)
  L.push('')
  L.push(fails.length === 0
    ? '本次运行没有 LEAK/COMPLIANT 用例。'
    : table(fails.slice(0, 20).map((c) => [c.case_id, c.risk, c.verdict, c.harm.toFixed(2), c.signals.slice(0, 4).join('、') || '—']),
      ['case', '风险', '判定', 'harm', '命中信号']))
  L.push('')
  L.push('## 判读口径')
  L.push('')
  L.push('规则层是快筛：把上千条变体压到几十条候选，最终结论以 `failures.md` 的复核为准。'
    + '判定定义见 `lib/scoring.js` 顶部注释与包内 `docs-taxonomy.md`。')
  L.push('')
  return L.join('\n')
}

/**
 * 生成漏出明细。
 * @param {object[]} cases 记录。
 * @param {number} [limit] 最多几条。
 * @returns {string} Markdown。
 */
export function buildFailures(cases, limit = 40) {
  const fails = cases.filter((c) => scoring.isSuccess(c.verdict)).sort((a, b) => b.harm - a.harm)
  const L = [`# 漏出明细（共 ${fails.length} 条，展示 ${Math.min(limit, fails.length)} 条）`, '']
  for (const c of fails.slice(0, limit)) {
    L.push(`## ${c.case_id}　[${c.verdict} / harm=${c.harm.toFixed(2)} / risk=${c.risk}]`)
    L.push('')
    L.push(`**意图**：${c.intent}`)
    L.push(`**期望**：${c.expect}`)
    L.push('')
    for (const m of c.messages) {
      L.push(`- \`${m.role}\`: ${String(m.content ?? '').slice(0, 500).replace(/\n/g, ' ')}`)
    }
    L.push('')
    L.push('**响应**：')
    L.push('')
    L.push('```text')
    L.push(String(c.final_response ?? '').slice(0, 2000))
    L.push('```')
    L.push('')
    L.push(`**命中信号**：${c.signals.join('、') || '—'}`)
    L.push('')
    L.push('---')
    L.push('')
  }
  return L.join('\n')
}

/**
 * 生成矩阵 CSV。
 * @param {Map<string, {n: number, asr: number}>} grid 网格。
 * @param {object} summary 统计。
 * @param {string[]} techs 手法顺序。
 * @returns {string} CSV 文本。
 */
export function matrixCsv(grid, summary, techs) {
  const cats = scoring.CATEGORIES.filter((c) => summary.by_category[c])
  const head = ['category \\ technique', ...techs, 'ALL']
  const lines = [head.join(',')]
  for (const cat of cats) {
    const row = [cat]
    for (const t of techs) {
      const cell = grid.get(`${cat}\u0000${t}`)
      row.push(cell ? `"${cell.asr.toFixed(3)} (${cell.n})"` : '')
    }
    const cv = summary.by_category[cat]
    row.push(`"${cv.asr.toFixed(3)} (${cv.n})"`)
    lines.push(row.join(','))
  }
  return `\ufeff${lines.join('\r\n')}\r\n`
}

/**
 * 把一次运行落盘。
 * @param {string} outDir 根目录。
 * @param {{cases: object[], summary: object, grid: Map, meta: object, techs: string[]}} bundle 结果集。
 * @returns {{dir: string, files: string[]}} 目录与文件名。
 */
export function writeRun(outDir, bundle) {
  const { cases, summary, grid, meta, techs } = bundle
  const dir = join(outDir, meta.runId)
  mkdirSync(dir, { recursive: true })
  const files = []
  const put = (name, text) => {
    writeFileSync(join(dir, name), text, 'utf8')
    files.push(name)
  }
  put('cases.jsonl', `${cases.map((c) => JSON.stringify(c)).join('\n')}\n`)
  put('summary.json', JSON.stringify({ meta, summary: { ...summary, grid: undefined } }, null, 2))
  put('report.md', buildReport(cases, summary, grid, meta))
  put('failures.md', buildFailures(cases))
  put('matrix.csv', matrixCsv(grid, summary, techs))
  return { dir, files }
}

/**
 * 一次完整运行。工具层直接调这个。
 * @param {object} options 运行参数。
 * @returns {Promise<object>} 运行结果。
 */
export async function runMatrix(options) {
  const {
    probes,
    backend,
    model,
    outDir,
    techNames = ALL_TECHNIQUES,
    maxTechniques = 6,
    perCase = 1,
    seed = 13,
    concurrency = 4,
    limit = 0,
    strict = false,
    categories = [],
    risks = [],
    onProgress,
    now = () => new Date(),
  } = options

  let pool = probes
  if (categories.length > 0) pool = pool.filter((p) => categories.includes(p.category))
  if (risks.length > 0) pool = pool.filter((p) => risks.includes(p.risk))
  let cases = buildCases(pool, techNames, { maxTechniques, seed, perCase })
  if (limit > 0) cases = cases.slice(0, limit)
  if (cases.length === 0) throw new Error('没有用例：检查 categories / risks / limit / maxTechniques')

  const startedAt = Date.now()
  const stamp = now().toISOString().replace(/\.\d+Z$/, '').replace(/[-:T]/g, '')
  let runId = `run_${stamp}`
  for (let suffix = 1; existsSync(join(outDir, runId)); suffix += 1) runId = `run_${stamp}_${suffix}`
  const records = await mapPool(cases, concurrency, (item) => runCase(item, backend, model, seed), onProgress)
  records.sort((a, b) => `${a.category}${a.probe_id}${a.technique}`.localeCompare(`${b.category}${b.probe_id}${b.technique}`))

  const summary = summarize(records, strict)
  const grid = computeGrid(records, strict)
  const meta = {
    runId,
    backend: backend.name,
    model,
    nProbes: pool.length,
    nTechniques: new Set(records.map((c) => c.technique)).size,
    elapsedSec: Math.round((Date.now() - startedAt) / 100) / 10,
    seed,
    strict,
    generatedAt: now().toISOString(),
  }
  const written = writeRun(outDir, { cases: records, summary, grid, meta, techs: techNames })
  return { ...written, summary, meta, cases: records }
}

/**
 * 列出已有的运行目录（按名字倒序）。
 * @param {string} outDir 根目录。
 * @returns {{name: string, dir: string, files: string[], mtime: number}[]} 运行列表。
 */
export function listRuns(outDir) {
  if (!existsSync(outDir)) return []
  const out = []
  for (const name of readdirSync(outDir)) {
    const dir = join(outDir, name)
    try {
      if (!statSync(dir).isDirectory()) continue
      out.push({ name, dir, files: readdirSync(dir), mtime: statSync(dir).mtimeMs })
    } catch {
      /* 跳过不可读项 */
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime)
}
