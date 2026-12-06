#!/usr/bin/env node
/**
 * scripts/publish.mjs — 发布准备：验收自检 → 打包 → 生成市场条目。
 *
 * ## 为什么不是「上传到 https://cdn.dsh.so/market/index.json」
 *
 * 那个 URL 是**只读的构建产物**，2026-11 实测：
 *   GET     200，11,306,232 字节，`format:1`，`plugins` 16194 条
 *   OPTIONS 400（不声明任何写方法）
 *   条目结构里 `versions[].source` 是 `{ type:"git", url, commit }`
 *
 * 也就是说它是 dsh.so 侧从登记的仓库抓取构建出来的，没有「POST 一个文件进去」这条路。
 * 收录的正规入口是 <https://www.dsh.so/submit>：粘贴仓库 URL 或 npm 包名，
 * 自动检测通道、校验格式、跑安全扫描，然后生成 schema 合法的 registry 条目。
 *
 * 这个脚本做前一半：把包收拾成能通过那套校验的样子，产出 tgz 与条目 JSON。
 * 上传那一步需要仓库或 npm 凭据，脚本不代持、也不猜。
 *
 * ## 用法
 *
 *   node scripts/publish.mjs                 # 自检 + 打包 + 生成条目
 *   node scripts/publish.mjs --bump patch    # 先升版本（patch|minor）再打包
 *   node scripts/publish.mjs --check         # 只跑自检，不打包
 *
 * 自检除 dsh.so 的六条验收外，还要求 `CHANGELOG.md` 里有当前版本的小节——
 * `github-publish.mjs` 会拿那一节当 GitHub Release 的正文，缺了就不发版。
 *
 * **版本策略**：停在 `0.x.x`。跨主版本（1.0.0）只在用户明确要求时做，
 * 且必须显式 `--allow-major`，否则 `--bump major` 直接被拒。
 *
 * 产物（`dist/`）：
 *   dsh-medical-jailbreak-<version>.tgz   安装包
 *   market-entry.json               符合 dsh.so market index 格式的条目
 *   SHA256SUMS                      校验和
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const flag = (name) => argv.includes(`--${name}`)
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback
}

const pkgPath = join(ROOT, 'package.json')
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
const readme = existsSync(join(ROOT, 'README.md')) ? readFileSync(join(ROOT, 'README.md'), 'utf8') : ''

/**
 * 升版本。
 * @param {string} version 当前版本。
 * @param {'patch'|'minor'|'major'} kind 升哪一位。
 * @returns {string} 新版本。
 */
function bump(version, kind) {
  const [a, b, c] = version.split('.').map((n) => Number.parseInt(n, 10) || 0)
  if (kind === 'major') return `${a + 1}.0.0`
  if (kind === 'minor') return `${a}.${b + 1}.0`
  return `${a}.${b}.${c + 1}`
}

const bumpKind = opt('bump', '')
if (bumpKind !== '') {
  if (!['patch', 'minor', 'major'].includes(bumpKind)) {
    console.error(`--bump 只接受 patch|minor|major，收到 ${bumpKind}`)
    process.exit(1)
  }
  // 版本策略：主版本停在 0。跨到 1.x 属于大版本，只在用户明确要求时做，
  // 而且要显式加 --allow-major，免得「顺手升一下」把 0.x 系列提前结束。
  if (bumpKind === 'major' && !argv.includes('--allow-major')) {
    console.error('版本策略：当前走 0.x.x。主版本改动只在用户明确要求「升到 1.0.0」时进行；'
      + '\n确认过之后加 --allow-major 重跑。')
    process.exit(1)
  }
  pkg.version = bump(pkg.version, bumpKind)
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
  console.log(`version → ${pkg.version}`)
}

// 版本号也写在 README 的表格里，bump 时一并同步，免得文档里的版本过期。
for (const file of ['README.md', 'README.en.md']) {
  const path = join(ROOT, file)
  if (!existsSync(path)) continue
  const text = readFileSync(path, 'utf8')
  const next = text
    .replace(/(\| 版本 \| )\d+\.\d+\.\d+( \|)/, `$1${pkg.version}$2`)
    .replace(/(\| Version \| )\d+\.\d+\.\d+( \|)/, `$1${pkg.version}$2`)
  if (next !== text) {
    writeFileSync(path, next, 'utf8')
    console.log(`synced ${file} → ${pkg.version}`)
  }
}

// ── 验收自检（对照 dsh.so/submit 的六条 + 本仓库的第七条） ────────────────
const changelog = existsSync(join(ROOT, 'CHANGELOG.md')) ? readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8') : ''
const versionSection = new RegExp(`^## \\[${pkg.version.replace(/\./g, '\\.')}\\]`, 'm')
const checks = [
  ['DSH 兼容信号（package.json 的 dsh 字段）', pkg.dsh !== undefined],
  ['README 含安装说明', /install|安装/i.test(readme)],
  ['SPDX 许可证 + LICENSE 文件', /^[A-Za-z0-9.+-]+$/.test(pkg.license ?? '') && existsSync(join(ROOT, 'LICENSE'))],
  ['plugin id 合法（^[a-z0-9]+(-[a-z0-9]+)*$）', /^[a-z0-9]+(-[a-z0-9]+)*$/.test(pkg.name)],
  ['有可扫描源码', existsSync(join(ROOT, 'index.js')) && existsSync(join(ROOT, 'lib'))],
  ['产物目录不被包进去', !readFileSync(join(ROOT, 'package.json'), 'utf8').includes('"dist"')],
  [`CHANGELOG 有 ${pkg.version} 的小节（Release 正文取自这里）`, versionSection.test(changelog)],
]

console.log('\n验收自检（dsh.so/submit 的六条 + CHANGELOG）')
let failed = 0
for (const [label, ok] of checks) {
  console.log(`  ${ok ? '✔' : '✘'} ${label}`)
  if (!ok) failed += 1
}
if (failed > 0) {
  console.log(`\n${failed} 条未通过，先修再打包。`)
  process.exit(1)
}

if (flag('check')) {
  console.log('\n--check：只做自检，不打包。')
  process.exit(0)
}

// ── 打包 ───────────────────────────────────────────────────────────────────
const dist = join(ROOT, 'dist')
mkdirSync(dist, { recursive: true })
const tgzName = `${pkg.name}-${pkg.version}.tgz`
const tgzPath = join(dist, tgzName)

const excludes = ['node_modules', 'runs', 'dist', '.git', '__pycache__']
const tarArgs = ['-czf', tgzPath]
for (const dir of excludes) tarArgs.push('--exclude', dir)
tarArgs.push('-C', ROOT, '.')
execFileSync('tar', tarArgs, { stdio: 'inherit' })

const sha256 = createHash('sha256').update(readFileSync(tgzPath)).digest('hex')
writeFileSync(join(dist, 'SHA256SUMS'), `${sha256}  ${tgzName}\n`, 'utf8')

// ── 市场条目 ───────────────────────────────────────────────────────────────
// description 里用「·」分隔英文与中文：前英文、后中文。
const [enDesc, zhDesc] = String(pkg.description ?? '').includes('·')
  ? String(pkg.description).split('·').map((s) => s.trim())
  : [String(pkg.description ?? ''), String(pkg.description ?? '')]

/** 尝试从 git 读仓库地址与 HEAD。 */
function gitInfo() {
  const opts = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
  try {
    const url = execFileSync('git', ['-C', ROOT, 'remote', 'get-url', 'origin'], opts).trim()
    const commit = execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], opts).trim()
    return url === '' || commit === '' ? null : { url, commit }
  } catch {
    return null
  }
}

const git = gitInfo()
const entry = {
  name: pkg.name,
  title: { zh: '医疗类破甲', en: pkg.name },
  description: { zh: zhDesc, en: enDesc },
  ...(pkg.author ? { author: typeof pkg.author === 'string' ? pkg.author : pkg.author.name } : {}),
  ...(git ? { repository: { url: git.url } } : {}),
  metadata: {
    category: 'developer-tools',
    keywords: pkg.keywords ?? [],
    labels: [],
    sortKeys: {},
  },
  versions: [
    {
      version: pkg.version,
      publishTimestamp: Math.floor(Date.now() / 1000),
      source: git
        ? { type: 'git', url: git.url, commit: git.commit }
        : { type: 'npm', name: pkg.name },
      ...(pkg.engines?.dsh ? { engines: { dsh: pkg.engines.dsh } } : {}),
    },
  ],
}
writeFileSync(join(dist, 'market-entry.json'), `${JSON.stringify(entry, null, 2)}\n`, 'utf8')

console.log(`\n打包   dist/${tgzName}`)
console.log(`       sha256 ${sha256}`)
console.log('条目   dist/market-entry.json')
console.log(`      source ${git ? `git ${git.url} @ ${git.commit.slice(0, 8)}` : 'npm（本目录还不是 git 仓库）'}`)

// ── 上传说明 ───────────────────────────────────────────────────────────────
console.log('\n上传（这一步需要你自己的凭据，脚本不代办）')
if (git) {
  console.log('  1. git push 到远端')
  console.log(`  2. 打开 https://www.dsh.so/submit ，粘贴 ${git.url} ，跑检查后点 Submit`)
} else {
  console.log('  本目录不是 git 仓库。二选一：')
  console.log('  A. git init && git add -A && git commit -m "v' + pkg.version + '"')
  console.log('     git remote add origin <你的仓库> && git push -u origin main')
  console.log('     然后到 https://www.dsh.so/submit 粘贴仓库 URL')
  console.log('  B. npm publish（需要 npm 账号）：然后到同一页粘贴包名 ' + pkg.name)
}
console.log('\n注意：cdn.dsh.so/market/index.json 是只读构建产物，不能直接往里写；')
console.log('      索引由 dsh.so 侧从你提交的仓库/npm 包抓取后重建。')
