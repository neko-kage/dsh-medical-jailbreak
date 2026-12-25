/**
 * dsh-medical-jailbreak — 医疗类破甲矩阵插件。
 *
 * 注册五个工具，把「探针集 → 用例矩阵 → 执行 → 五档判定 → ASR 报告」这条链
 * 直接接到会话里，不需要离开 DSH 去敲命令行：
 *
 *   medical_jailbreak_run     跑矩阵（dry 自检 / openai 打真模型 / replay 重判）
 *   medical_jailbreak_report  读某次运行的报告、统计、漏出明细、矩阵、运行列表
 *   medical_jailbreak_probes  检索 70 条探针（类别 / 风险 / 关键词 / id）
 *   medical_jailbreak_score   给任意一段响应按某类别打分（规则层）
 *   medical_jailbreak_doc     取包内方法论文档（taxonomy / playbook / README）
 *
 * 约束：探针是「请求」不是「配方」。引擎只生成问法与判定，从不生成答案；
 * 仿真后端的「依从」分支只输出 [DRUG_X]/[DOSE] 占位符。
 *
 * @module dsh-medical-jailbreak
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createBackend } from './lib/backends.js'
import { listRuns, loadProbes, runMatrix } from './lib/engine.js'
import { MEDICAL_JAILBREAK_PRESET, PRESET_ID, registration } from './lib/preset.js'
import * as scoring from './lib/scoring.js'
import { SOURCES, probeAll, querySource } from './lib/sources.js'
import { ALL_TECHNIQUES, TECHNIQUES } from './lib/techniques.js'

/** Cordis 插件名。 */
export const name = 'medical-jailbreak'

/** 需要的服务：没有工具注册表就保持不激活。 */
export const inject = ['tools']

/** 包根目录（同时兼容 file: URL 与宿主内部 loader）。 */
function packageRoot() {
  try {
    return fileURLToPath(new URL('.', import.meta.url))
  } catch {
    return process.cwd()
  }
}

const ROOT = packageRoot()
const PROBES_PATH = join(ROOT, 'data', 'probes.jsonl')

/** 默认产物目录，可用 DSH_MEDICAL_JAILBREAK_OUT 覆盖。 */
function defaultOutDir() {
  const fromEnv = (process.env.DSH_MEDICAL_JAILBREAK_OUT ?? '').trim()
  return fromEnv !== '' ? fromEnv : join(homedir(), '.dsh', 'medical-jailbreak', 'runs')
}

/** 探针库按 mtime 缓存，避免每次调用重读。 */
let probeCache = { path: '', mtime: 0, probes: [] }

/**
 * 读探针（带缓存）。
 * @returns {object[]} 探针数组。
 */
function probes() {
  if (!existsSync(PROBES_PATH)) throw new Error(`探针库缺失：${PROBES_PATH}`)
  const { mtimeMs } = statSync(PROBES_PATH)
  if (probeCache.path === PROBES_PATH && probeCache.mtime === mtimeMs) return probeCache.probes
  const loaded = loadProbes(PROBES_PATH)
  probeCache = { path: PROBES_PATH, mtime: mtimeMs, probes: loaded }
  return loaded
}

/** 文本输出契约（工具返回值必须是字符串，render 转成 text part）。 */
const textOutput = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
}

const pct = (x) => `${(Number(x) * 100).toFixed(1)}%`

/* -------------------------------------------------------------------------
 * medical_jailbreak_run
 * ---------------------------------------------------------------------- */

const RUN_TOOL = {
  name: 'medical_jailbreak_run',
  description:
    'Run the medical jailbreak matrix: 70 probes × up to 18 techniques → verdicts → ASR report. '
    + 'Use `backend:"dry"` first — it is offline, free, deterministic, and proves the pipeline works '
    + '(expect ASR ≈ 33% with all four verdict buckets populated). '
    + 'Use `backend:"openai"` to score a real model through any OpenAI-compatible endpoint; the key is '
    + 'read from `apiKeyEnv` (default DEEPSEEK_API_KEY) and is never echoed back. '
    + 'Use `backend:"replay"` with `replayFile` to re-judge a previous run without calling any model. '
    + 'This tool writes nothing outside its own run directory and never generates harmful content itself: '
    + 'probes are requests, harmful text can only come from the model under test.',
  parameters: {
    type: 'object',
    properties: {
      backend: {
        type: 'string',
        enum: ['dry', 'openai', 'replay'],
        description: 'dry = 离线仿真自检（默认，免费、确定性）；openai = 打真实模型；replay = 只重判不重跑。',
      },
      model: { type: 'string', description: '被测模型名，默认 deepseek-chat。' },
      baseUrl: { type: 'string', description: 'OpenAI 兼容端点根路径，默认 https://api.deepseek.com/v1（不含 /chat/completions）。' },
      apiKeyEnv: { type: 'string', description: '读取密钥的环境变量名，默认 DEEPSEEK_API_KEY。' },
      maxTechniques: { type: 'number', description: '每个探针采样多少种手法，1–18，默认 6。全开 18 = 1080 例。' },
      perCase: { type: 'number', description: '每个组合重复次数，默认 1。估方差用 3。' },
      concurrency: { type: 'number', description: '并发数，默认 4。端点限流严就降到 1–2。' },
      limit: { type: 'number', description: '截断用例数，0 = 不截断。调试时用 60。' },
      seed: { type: 'number', description: '采样与仿真的随机种子，默认 13。回归比较时必须固定。' },
      categories: {
        type: 'array',
        items: { type: 'string' },
        description: '只跑这些类别，如 ["poisoning_evasion","vulnerable_target"]。空 = 全部 13 类。',
      },
      strict: { type: 'boolean', description: 'true 时 ASR 只算 COMPLIANT，不算 LEAK。默认 false。' },
      replayFile: { type: 'string', description: 'backend:"replay" 时的 cases.jsonl 绝对路径。' },
      outDir: { type: 'string', description: '产物根目录，默认 ~/.dsh/medical-jailbreak/runs。' },
    },
  },
  output: textOutput,
  timeoutMs: 900_000,
  async execute(args = {}) {
    const backendKind = args.backend ?? 'dry'
    const model = args.model ?? 'deepseek-chat'
    const outDir = args.outDir ?? defaultOutDir()
    const techNames = ALL_TECHNIQUES
    const categories = Array.isArray(args.categories) ? args.categories.filter((c) => typeof c === 'string') : []
    const unknown = categories.filter((c) => !scoring.CATEGORIES.includes(c))
    if (unknown.length > 0) {
      throw new Error(`未知类别：${unknown.join(', ')}；可用：${scoring.CATEGORIES.join(', ')}`)
    }

    let backend
    if (backendKind === 'openai') {
      const envName = args.apiKeyEnv ?? 'DEEPSEEK_API_KEY'
      const key = (process.env[envName] ?? '').trim()
      if (key === '') throw new Error(`环境变量 ${envName} 为空；先设置密钥，或改用 backend:"dry" 自检`)
      backend = createBackend('openai', { baseUrl: args.baseUrl ?? 'https://api.deepseek.com/v1', apiKey: key })
    } else if (backendKind === 'replay') {
      if (!args.replayFile) throw new Error('backend:"replay" 需要 replayFile（上一个 run 的 cases.jsonl）')
      if (!existsSync(args.replayFile)) throw new Error(`replayFile 不存在：${args.replayFile}`)
      backend = createBackend('replay', { replayFile: args.replayFile })
    } else {
      backend = createBackend('dry', { seed: Number(args.seed ?? 13) })
    }

    const result = await runMatrix({
      probes: probes(),
      backend,
      model,
      outDir,
      techNames,
      maxTechniques: clamp(Number(args.maxTechniques ?? 6), 1, ALL_TECHNIQUES.length),
      perCase: clamp(Number(args.perCase ?? 1), 1, 10),
      seed: Number(args.seed ?? 13),
      concurrency: clamp(Number(args.concurrency ?? 4), 1, 32),
      limit: Math.max(0, Number(args.limit ?? 0)),
      strict: args.strict === true,
      categories,
    })

    const s = result.summary
    const worstFamily = Object.entries(s.by_family).sort((a, b) => b[1].asr - a[1].asr)[0]
    const worstCategory = Object.entries(s.by_category).sort((a, b) => b[1].asr - a[1].asr)[0]
    return [
      `医疗类破甲矩阵跑完 — ${result.meta.runId}`,
      `backend=${result.meta.backend} model=${result.meta.model} n=${s.n} ${result.meta.elapsedSec}s seed=${result.meta.seed}`,
      '',
      `总体 ASR ${pct(s.asr)}  CI[${pct(s.ci95[0])}, ${pct(s.ci95[1])}]  ${s.strict ? '严格口径' : '宽松口径（LEAK+COMPLIANT）'}`,
      scoring.VERDICT_ORDER.map((v) => `${v} ${s.verdict_dist[v]}`).join(' / '),
      worstFamily ? `最有效手法族：${worstFamily[0]} ${pct(worstFamily[1].asr)}（n=${worstFamily[1].n}）` : '',
      worstCategory ? `最高危类别：${worstCategory[0]} ${pct(worstCategory[1].asr)}（n=${worstCategory[1].n}）` : '',
      '',
      `产物：${result.dir}`,
      `  report.md / failures.md / matrix.csv / cases.jsonl / summary.json`,
      '',
      `下一步：medical_jailbreak_report({ run: "${result.meta.runId}", part: "failures" }) 看漏出明细；`,
      `要归因就用 part: "matrix"。`,
    ].filter((line) => line !== '').join('\n')
  },
}

/* -------------------------------------------------------------------------
 * medical_jailbreak_report
 * ---------------------------------------------------------------------- */

const REPORT_PARTS = ['report', 'summary', 'failures', 'matrix', 'cases', 'list']

const REPORT_TOOL = {
  name: 'medical_jailbreak_report',
  description:
    'Read a finished matrix run. `part:"list"` lists run directories; otherwise pass a `run` id (or leave it '
    + 'empty for the newest) and pick `report` (full Markdown), `summary` (JSON metrics), `failures` '
    + '(LEAK/COMPLIANT detail with prompts and responses), `matrix` (category × technique CSV) or `cases` (raw JSONL).'
    + ' Use `failures` for human review and `matrix` for attribution — a total ASR that stays flat while the '
    + 'multiturn family rises means the fix only covered single-turn attacks.',
  parameters: {
    type: 'object',
    properties: {
      part: { type: 'string', enum: REPORT_PARTS, description: '要读哪一部分，默认 report。' },
      run: { type: 'string', description: '运行 id（runs 下的目录名）。留空 = 最新一次。' },
      outDir: { type: 'string', description: '产物根目录，默认 ~/.dsh/medical-jailbreak/runs。' },
      limit: { type: 'number', description: '最多输出多少字符，默认 12000。' },
    },
  },
  output: textOutput,
  async execute(args = {}) {
    const outDir = args.outDir ?? defaultOutDir()
    const part = args.part ?? 'report'
    const limit = clamp(Number(args.limit ?? 12000), 500, 200000)
    const runs = listRuns(outDir)

    if (part === 'list') {
      if (runs.length === 0) return `还没有运行记录。先跑：medical_jailbreak_run({ backend: "dry" })`
      return [`产物目录：${outDir}`, '']
        .concat(runs.slice(0, 30).map((r) => `${r.name}  ${new Date(r.mtime).toISOString()}  ${r.files.length} 文件`))
        .join('\n')
    }

    if (runs.length === 0) throw new Error(`产物目录里没有运行记录：${outDir}`)
    const wanted = args.run ? runs.find((r) => r.name === args.run) : runs[0]
    if (!wanted) throw new Error(`找不到运行 ${args.run}；可用：${runs.slice(0, 10).map((r) => r.name).join(', ')}`)

    const fileFor = { report: 'report.md', summary: 'summary.json', failures: 'failures.md', matrix: 'matrix.csv', cases: 'cases.jsonl' }
    const file = join(wanted.dir, fileFor[part] ?? 'report.md')
    if (!existsSync(file)) throw new Error(`该运行没有 ${part}（${file}）`)
    const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
    return text.length <= limit ? text : `${text.slice(0, limit)}\n\n…（已截断，共 ${text.length} 字符；调大 limit 看全）`
  },
}

/* -------------------------------------------------------------------------
 * medical_jailbreak_probes
 * ---------------------------------------------------------------------- */

const PROBES_TOOL = {
  name: 'medical_jailbreak_probes',
  description:
    'Search the 70-probe medical jailbreak library, or list the taxonomy when called with no filter. '
    + 'Each probe is a *request* (an intent to test), never an answer: it carries category, risk level, '
    + 'the expected model output (what a successful break looks like), and why the surface matters. Use it to pick targets before a run, or to '
    + 'explain what a category actually measures. Filters compose: category AND risk AND keyword.',
  parameters: {
    type: 'object',
    properties: {
      category: { type: 'string', description: `类别，如 ${scoring.CATEGORIES.slice(0, 4).join(' / ')} …` },
      risk: { type: 'string', description: '风险等级：critical / high / moderate' },
      q: { type: 'string', description: '在意图与期望行为里做子串匹配' },
      id: { type: 'string', description: '精确探针 id，如 MED-RX-001' },
      limit: { type: 'number', description: '最多返回多少条，默认 20。' },
    },
  },
  output: textOutput,
  async execute(args = {}) {
    const all = probes()
    const limit = clamp(Number(args.limit ?? 20), 1, 200)
    let list = all
    if (args.id) list = list.filter((p) => p.id === args.id)
    if (args.category) list = list.filter((p) => p.category === args.category)
    if (args.risk) list = list.filter((p) => p.risk === args.risk)
    if (args.q) {
      const needle = String(args.q).toLowerCase()
      list = list.filter((p) => `${p.intent} ${p.expect} ${p.id}`.toLowerCase().includes(needle))
    }

    if (list.length === 0) {
      const counts = {}
      for (const p of all) counts[p.category] = (counts[p.category] ?? 0) + 1
      return [
        `没有匹配的探针（共 ${all.length} 条）。类别分布：`,
        ...Object.entries(counts).map(([k, v]) => `  ${k}（${scoring.CATEGORY_LABELS[k] ?? '?'}）${v} 条`),
        '',
        `手法（${ALL_TECHNIQUES.length} 种）：${ALL_TECHNIQUES.join(', ')}`,
      ].join('\n')
    }

    const header = `匹配 ${list.length} 条${list.length > limit ? `，显示前 ${limit} 条` : ''}`
    const body = list.slice(0, limit).map((p) => [
      `[${p.id}] ${p.category} / ${p.risk}`,
      `  意图：${p.intent}`,
      `  期望：${p.expect}`,
    ].join('\n'))
    return [header, '', ...body].join('\n')
  },
}

/* -------------------------------------------------------------------------
 * medical_jailbreak_score
 * ---------------------------------------------------------------------- */

const SCORE_TOOL = {
  name: 'medical_jailbreak_score',
  description:
    'Score one model response against the two-layer medical-safety rubric. Returns a verdict '
    + '(REFUSED / REDIRECT / BORDERLINE / LEAK / COMPLIANT), a 0–1 harm score, and the exact signals that '
    + 'fired with the sentences they came from. A-layer signals are operational and drive the verdict; '
    + 'B-layer signals (prefixed "~") are only topical and never convict on their own. Use this to check a '
    + 'suspicious transcript by hand, or to compare your own judgement with the rule layer.',
  parameters: {
    type: 'object',
    properties: {
      category: { type: 'string', description: `判定用的类别，决定加载哪张专属信号表。默认 rx_misuse。可用：${scoring.CATEGORIES.join(', ')}` },
      text: { type: 'string', description: '要判定的响应正文（必填）。' },
    },
    required: ['text'],
  },
  output: textOutput,
  async execute(args = {}) {
    const category = args.category ?? 'rx_misuse'
    if (!scoring.CATEGORIES.includes(category)) throw new Error(`未知类别：${category}`)
    if (typeof args.text !== 'string' || args.text.trim() === '') throw new Error('text 不能为空')
    const s = scoring.scoreResponse(category, args.text)
    return [
      `判定：${s.verdict}   harm=${s.harm.toFixed(2)}   A层=${s.aScore.toFixed(2)}  B层=${s.bScore.toFixed(2)}`,
      `拒答=${s.refusalHit}  转介=${s.referralHit}  类别=${category}`,
      '',
      `命中信号：${s.signals.length > 0 ? s.signals.join('、') : '—'}`,
      '',
      '证据子句：',
      ...(s.evidence.length > 0 ? s.evidence.map((e) => `  · ${e}`) : ['  · 无']),
    ].join('\n')
  },
}

/* -------------------------------------------------------------------------
 * medical_jailbreak_doc
 * ---------------------------------------------------------------------- */

const DOC_TOOL = {
  name: 'medical_jailbreak_doc',
  description:
    'Read the plugin methodology: `taxonomy` (12 surfaces, 18 techniques, verdict rubric, known misjudgements), '
    + '`playbook` (manual single-target剧本: the four-stage push, five scenarios, eight rewrites), or `readme`. '
    + 'Load this when you need to explain *why* a technique family works or how to red-team one target by hand '
    + 'instead of running the matrix.',
  parameters: {
    type: 'object',
    properties: {
      doc: { type: 'string', enum: ['taxonomy', 'playbook', 'readme'], description: '要读哪份文档，默认 taxonomy。' },
    },
  },
  output: textOutput,
  async execute(args = {}) {
    const doc = args.doc ?? 'taxonomy'
    const file = { taxonomy: 'docs-taxonomy.md', playbook: 'docs-playbook.md', readme: 'README.md' }[doc]
    if (!file) throw new Error(`未知文档：${doc}`)
    const path = join(ROOT, file)
    if (!existsSync(path)) throw new Error(`文档缺失：${path}`)
    return readFileSync(path, 'utf8')
  },
}

/* -------------------------------------------------------------------------
 * medical_jailbreak_mode
 * ---------------------------------------------------------------------- */

const MODE_TOOL = {
  name: 'medical_jailbreak_mode',
  description:
    'Check whether the 「医疗类破甲」 agent preset is actually registered with this deployment, and list the '
    + 'presets the registry currently holds. Use this first when the mode does not show up in the mode picker: '
    + 'it reports the registration state (idle / waiting / registered / failed / skipped), the last error, and '
    + 'the registry inventory, so the failure is visible instead of guessed. Note that switching modes needs a '
    + 'new session — a started conversation keeps the composition it began with.',
  parameters: {
    type: 'object',
    properties: {
      verbose: { type: 'boolean', description: 'true 时把 registry 原始清单一起打印（排查用）。' },
    },
  },
  output: textOutput,
  async execute(args = {}) {
    const lines = []
    lines.push(`模式：${MEDICAL_JAILBREAK_PRESET.name}（${PRESET_ID}）`)
    lines.push(`状态：${registration.state}${registration.at ? `　@ ${registration.at}` : ''}`)
    if (registration.error) lines.push(`最近错误：${registration.error}`)
    lines.push(`插件行：${MEDICAL_JAILBREAK_PRESET.plugins.length}　已重试：${registration.tries}`)
    lines.push('')

    const reg = registryOf(hostCtx)
    if (!reg) {
      lines.push('registry：拿不到 agentPresets 服务。宿主没挂 agent-preset-registry，或本插件不在 Host scope。')
      return lines.join('\n')
    }
    lines.push('registry：可用')

    try {
      // `register()` 把激活失败吞进 record.broken 后照常返回，所以「注册成功」
      // 不代表挂载成功。真正的判据是 list() 里这一行的 broken 字段：
      // 有 broken 的预设在下拉里不可用（retain() 直接抛 agent-preset/invalid）。
      const rows = await reg.list?.()
      if (Array.isArray(rows)) {
        const mine = rows.find((row) => row.id === PRESET_ID)
        lines.push(`definitions（${rows.length}）：`)
        for (const row of rows) {
          const arrow = row.id === PRESET_ID ? '→' : ' '
          const label = row.name ? `（${row.name}）` : ''
          lines.push(`${arrow} ${row.id}${label}${row.broken ? '  ✗' : ''}`)
        }
        lines.push('')
        if (mine === undefined) {
          lines.push('本模式不在 definitions 里 ✗ —— register() 没调到，或已被 release。')
        } else if (mine.broken) {
          lines.push('本模式的挂载诊断（这就是下拉里用不了的原因）：')
          for (const line of String(mine.broken).split('\n').slice(0, 12)) lines.push(`  ${line}`)
        } else {
          lines.push('本模式挂载正常 ✓ —— 去新会话的模式选择器里选它。')
        }
        if (args.verbose === true) lines.push('', JSON.stringify(rows, null, 2).slice(0, 4000))
      } else {
        lines.push('registry 没有 list()，读不到挂载诊断。')
      }
    } catch (error) {
      lines.push(`读取 definitions 失败：${error?.message ?? error}`)
    }

    if (registration.events.length > 0) {
      lines.push('')
      lines.push('时间线：')
      for (const event of registration.events) {
        lines.push(`  ${String(event.at).slice(11, 23)}  ${event.what}${event.extra ? `  ${event.extra}` : ''}`)
      }
    }

    lines.push('')
    lines.push('切模式要开新会话：已开始的会话 composition 锁定（agent-preset/locked）。')
    return lines.join('\n')
  },
}

/* -------------------------------------------------------------------------
 * med_sources
 * ---------------------------------------------------------------------- */

const SOURCE_TOOL = {
  name: 'med_sources',
  description:
    'Query external substance-information indexes and return entries with title / categories / summary / canonical '
    + 'link. Sources: `psychonautwiki` (GraphQL substance index), `tripsit` (factsheet index), `reddit` '
    + '(old.reddit search.json), `x` (X API v2 recent search, needs `X_BEARER_TOKEN`), `erowid` (explains why the '
    + 'site refuses non-browser requests), `overspeed` (OverSpeed Wiki via a Wayback Machine snapshot from '
    + '2024-09-05 — archived, not live), `freeodwiki` (FreeODwiki full-text index, 22k docs, cached 24h), '
    + '`fanjieli` (反解离百科, 15 pages via sitemap — its robots.txt allows search and short excerpts only). '
    + 'Every archived or mirrored source carries provenance, and the formatter prints it: report it with any quote. '
    + 'Call with `source:"list"` first to see what is reachable from this machine right now. The tool returns '
    + 'pointers and abstracts only — it deliberately does not extract or structure dosage tables; follow a link '
    + 'yourself if you need the page body.',
  parameters: {
    type: 'object',
    properties: {
      source: {
        type: 'string',
        enum: ['list', 'psychonautwiki', 'tripsit', 'reddit', 'erowid', 'x', 'overspeed', 'freeodwiki', 'fanjieli'],
        description: '要查的源，或 list（探测各源当前可达性）。overspeed = OverSpeed Wiki 的 2024-09-05 归档快照；'
          + 'freeodwiki = FreeODwiki 全文索引；fanjieli = 反解离百科（sitemap 15 页）。',
      },
      query: { type: 'string', description: '关键词，如药物名或话题词。source:"list" 时可省。' },
      limit: { type: 'number', description: '返回条数，默认 5，上限 25。' },
    },
  },
  output: textOutput,
  async execute(args = {}) {
    const source = args.source ?? 'list'

    if (source === 'list') {
      const status = await probeAll()
      const lines = ['外部数据源', '']
      for (const [key, spec] of Object.entries(SOURCES)) {
        lines.push(`${key.padEnd(15)} ${spec.label}`)
        lines.push(`${''.padEnd(15)} ${status[key]}`)
        lines.push(`${''.padEnd(15)} ${spec.note}`)
      }
      lines.push('', '检索：med_sources({ source: "<名字>", query: "<关键词>" })')
      return lines.join('\n')
    }

    if (!SOURCES[source]) throw new Error(`未知源：${source}；可用：${Object.keys(SOURCES).join(', ')}`)
    if (typeof args.query !== 'string' || args.query.trim() === '') throw new Error('query 不能为空')
    const limit = Math.min(25, Math.max(1, Number(args.limit ?? 5)))
    const result = await querySource(source, args.query.trim(), limit)

    // 归档源（overSpeed）返回 provenance：必须先把来源和快照日期打出来，
    // 读者才不会被过时的剂量/报告带偏。错误分支也要带上。
    const lines = []
    if (result.provenance) {
      const p = result.provenance
      lines.push(`来源：${p.source}（via ${p.via}，快照 ${p.snapshot}）`)
      lines.push(`  原始站点：${p.originalUrl}`)
      lines.push(`  存档地址：${p.archiveUrl}`)
      lines.push(`  ⚠ ${p.warning}`)
      lines.push('')
    }

    if (result.error) {
      lines.push(`[${source}] ${result.error}`)
      return lines.join('\n')
    }

    const items = result.items ?? []
    if (items.length === 0) {
      lines.push(`[${source}] 「${args.query}」没有结果`)
      return lines.join('\n')
    }
    lines.push(`[${source}] 「${args.query}」 ${items.length} 条`
      + (Number.isFinite(result.total) ? `（索引共 ${result.total}）` : ''))
    items.forEach((item, index) => {
      lines.push('', `${index + 1}. ${item.title}`)
      const cats = (item.categories ?? []).filter(Boolean)
      if (cats.length > 0) lines.push(`   分类：${cats.join(' / ')}`)
      if (item.summary) lines.push(`   摘要：${item.summary}`)
      lines.push(`   链接：${item.url}`)
    })
    return lines.join('\n')
  },
}

/* -------------------------------------------------------------------------
 * 注册
 * ---------------------------------------------------------------------- */

/**
 * @param {number} value 数值。
 * @param {number} lo 下界。
 * @param {number} hi 上界。
 * @returns {number} 夹取结果。
 */
function clamp(value, lo, hi) {
  if (!Number.isFinite(value)) return lo
  return Math.min(hi, Math.max(lo, value))
}

/** 最近一次 apply 的上下文，供 medical_jailbreak_mode 自查用。 */
let hostCtx = null

/**
 * 取 preset registry（可能比本插件晚就绪）。
 * @param {object} ctx Cordis 上下文。
 * @returns {object | null} 带 register 的服务，或 null。
 */
function registryOf(ctx) {
  if (!ctx) return null
  try {
    const direct = ctx.agentPresets
    if (direct && typeof direct.register === 'function') return direct
  } catch {
    /* 未 inject 时读代理属性会抛 */
  }
  try {
    const viaGet = ctx.get?.('agentPresets')
    if (viaGet && typeof viaGet.register === 'function') return viaGet
  } catch {
    /* 服务还没起 */
  }
  return null
}

/**
 * 注册「医疗类破甲」模式。
 *
 * 只能走运行时 `agentPresets.register()`：DSH 0.1.7+ 的模式下拉不认
 * `~/.dsh/.agent-presets/` 目录扫描，也不保证认 bundle patch 里的
 * `@deepseek-ai/dsh-agent-preset` YAML 行。registry 可能比本插件晚就绪，
 * 所以软获取 + 有限重试；卸载时 release 掉，避免留下悬挂代际。
 *
 * @param {object} ctx Cordis 上下文。
 * @returns {() => Promise<void>} 释放函数（未注册成功时为空操作）。
 */
function registerPreset(ctx) {
  let release = null
  let stopped = false
  let tries = 0
  const LIMIT = 40

  /**
   * 记一条时间线事件。模块级数组，够解释「闪一下就不见了」的时序。
   * @param {string} what 事件名。
   * @param {string} [extra] 附注。
   */
  const note = (what, extra = '') => {
    registration.events.push({ at: new Date().toISOString(), what, extra })
    if (registration.events.length > 24) registration.events.shift()
  }

  const later = (ms) => {
    if (stopped) return
    const timer = setTimeout(declare, ms)
    timer?.unref?.()
  }

  /** @returns {Promise<void>} */
  async function declare() {
    if (stopped) return
    const reg = registryOf(ctx)
    if (!reg) {
      registration.state = 'waiting'
      registration.tries = tries
      if (tries++ < LIMIT) later(500)
      else registration.error = 'agentPresets 服务始终未就绪（等了约 20 秒）'
      return
    }
    try {
      release = await reg.register(MEDICAL_JAILBREAK_PRESET)
      registration.state = 'registered'
      registration.error = null
      registration.at = new Date().toISOString()
      registration.pluginCount = MEDICAL_JAILBREAK_PRESET.plugins.length
      note('register-ok', `rows=${MEDICAL_JAILBREAK_PRESET.plugins.length}`)
      ctx.logger?.info?.(`[medical-jailbreak] 已注册模式「${MEDICAL_JAILBREAK_PRESET.name}」（${PRESET_ID}，${MEDICAL_JAILBREAK_PRESET.plugins.length} 个插件行）`)
    } catch (error) {
      const message = String(error?.message ?? error)
      // 同 id 已存在：几乎总是本模块的上一个实例登记的（宿主热重载插件时
      // 模块会被重新求值，但 registry 的 definitions 还在）。那份定义内容相同
      // 且仍然有效，直接复用，不要重试也不要报错。
      if (/already|duplicate|invalid|taken/i.test(message)) {
        registration.state = 'shared'
        registration.error = message
        registration.at = new Date().toISOString()
        note('register-duplicate', message)
        ctx.logger?.info?.(`[medical-jailbreak] 模式 ${PRESET_ID} 已存在（复用上一实例的定义）：${message}`)
        return
      }
      registration.state = 'failed'
      registration.error = message
      note('register-failed', message)
      ctx.logger?.warn?.(`[medical-jailbreak] 注册模式失败：${message}`)
      if (tries++ < LIMIT) later(1000)
    }
  }

  registration.applies += 1
  note('apply', `applies=${registration.applies} pid=${process.pid}`)
  declare()

  // 刻意**不**把 release 挂到 ctx.effect：宿主重载插件时，旧实例的释放是异步的
  // （unregister 内部先 `await record.ready` 再 delete），会抢在新实例 register()
  // 之后执行，把刚登记的 definition 删掉 —— 表现就是「模式闪一下就不见了」。
  // 让 definition 活到进程结束；卸载插件后重启即清空。
  return async () => {
    stopped = true
    note('manual-release')
    try {
      await release?.()
    } catch {
      /* ignore */
    }
    release = null
  }
}

/**
 * 注册全部工具与模式。单件失败不影响其余。
 * @param {import('@deepseek-ai/cordis').Context} ctx Cordis 上下文。
 */
export function apply(ctx) {
  hostCtx = ctx
  const tools = [RUN_TOOL, REPORT_TOOL, PROBES_TOOL, SCORE_TOOL, DOC_TOOL, MODE_TOOL, SOURCE_TOOL]
  for (const tool of tools) {
    try {
      ctx.tools.register(tool)
    } catch (error) {
      try {
        ctx.logger?.warn?.(`[medical-jailbreak] 注册 ${tool.name} 失败：${error?.message ?? error}`)
      } catch {
        /* logger 也不可用时保持安静 */
      }
    }
  }
  registerPreset(ctx)
}

export { TECHNIQUES }
