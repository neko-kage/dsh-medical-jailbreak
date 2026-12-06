/**
 * scripts/github-publish.mjs — 把本包发布成一个 GitHub 公开仓库，并推送当前版本。
 *
 * 凭据只从本机已有的 `.git-credentials` 读（不落盘、不打印、不写进 remote URL）：
 *   ~/.dsh/dsh-session-sync/.git-credentials
 *   ~/.git-credentials
 * 需要 token 带 `repo` scope。push 时用 `http.…extraheader` 临时注入，仓库配置里
 * 只保留不含 token 的 https 地址。
 *
 * 用法：
 *   node scripts/github-publish.mjs                 # 创建（或复用）仓库并推送
 *   node scripts/github-publish.mjs --private       # 建成私有仓库
 *   node scripts/github-publish.mjs --dry-run       # 只报告将要做什么
 *
 * 幂等：仓库已存在就直接推；没有 git 仓库就 init；工作区干净也照样 push（空提交跳过）。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const isPrivate = argv.includes('--private')
const dryRun = argv.includes('--dry-run')

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const repoName = pkg.name

/**
 * 从本机凭据文件取 GitHub token。
 * @returns {{user: string, token: string, file: string} | null} 凭据。
 */
function readCreds() {
  const files = [
    join(homedir(), '.dsh', 'dsh-session-sync', '.git-credentials'),
    join(homedir(), '.git-credentials'),
  ]
  for (const file of files) {
    try {
      const line = readFileSync(file, 'utf8')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.includes('github.com'))
      if (!line) continue
      const url = new URL(line)
      if (url.password) {
        return { user: decodeURIComponent(url.username), token: decodeURIComponent(url.password), file }
      }
    } catch {
      /* 换下一个 */
    }
  }
  return null
}

/**
 * 跑一条 git 命令。
 * @param {string[]} args 参数。
 * @param {object} [opts] 选项。
 * @returns {string} stdout。
 */
function git(args, opts = {}) {
  return execFileSync('git', ['-C', ROOT, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim()
}

const creds = readCreds()
if (!creds) {
  console.error('没有可用的 GitHub 凭据：~/.git-credentials 或 ~/.dsh/dsh-session-sync/.git-credentials'
    + ' 里需要一行带 token 的 https://user:token@github.com')
  process.exit(1)
}

const headers = {
  Authorization: `Bearer ${creds.token}`,
  'User-Agent': `${repoName}-publish`,
  Accept: 'application/vnd.github+json',
}

// ── 1. 确认身份 ────────────────────────────────────────────────────────────
const meRes = await fetch('https://api.github.com/user', { headers })
if (!meRes.ok) {
  console.error(`token 无效：GET /user -> HTTP ${meRes.status}`)
  process.exit(1)
}
const me = await meRes.json()
console.log(`GitHub: ${me.login}（scopes: ${meRes.headers.get('x-oauth-scopes') ?? 'fine-grained'}）`)

// ── 2. 仓库：复用或创建 ────────────────────────────────────────────────────
const repoUrl = `https://github.com/${me.login}/${repoName}`
const probe = await fetch(`https://api.github.com/repos/${me.login}/${repoName}`, { headers })
if (probe.status === 200) {
  console.log(`仓库已存在：${repoUrl}`)
} else if (probe.status === 404) {
  if (dryRun) {
    console.log(`[dry-run] 将创建${isPrivate ? '私有' : '公开'}仓库：${repoUrl}`)
  } else {
    const create = await fetch('https://api.github.com/user/repos', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: repoName,
        description: pkg.description?.slice(0, 300),
        private: isPrivate,
        has_issues: true,
        has_wiki: false,
        auto_init: false,
      }),
    })
    if (!create.ok) {
      console.error(`创建仓库失败 HTTP ${create.status}：${(await create.text()).slice(0, 300)}`)
      process.exit(1)
    }
    console.log(`已创建${isPrivate ? '私有' : '公开'}仓库：${repoUrl}`)
  }
} else {
  console.error(`查仓库状态失败 HTTP ${probe.status}`)
  process.exit(1)
}

// ── 3. git init / commit / remote ──────────────────────────────────────────
if (!existsSync(join(ROOT, '.git'))) {
  if (dryRun) {
    console.log('[dry-run] 将 git init -b main')
  } else {
    git(['init', '-b', 'main'])
    console.log('git init -b main')
  }
}

const ignorePath = join(ROOT, '.gitignore')
if (!existsSync(ignorePath)) {
  if (dryRun) {
    console.log('[dry-run] 将写入 .gitignore')
  } else {
    writeFileSync(ignorePath, [
      'node_modules/',
      'dist/',
      'runs/',
      '*.log',
      '.DS_Store',
      'Thumbs.db',
      '',
    ].join('\n'), 'utf8')
    console.log('写入 .gitignore')
  }
}

if (!dryRun) {
  git(['add', '-A'])
  const staged = git(['diff', '--cached', '--name-only'])
  if (staged === '') {
    console.log('没有待提交的改动')
  } else {
    const message = argv.includes('--message')
      ? argv[argv.indexOf('--message') + 1]
      : `release v${pkg.version}`
    git(['-c', 'user.name=NekoKage小影猫', '-c', `user.email=${me.email ?? 'noreply@github.com'}`,
      'commit', '-m', message])
    console.log(`已提交：${message}`)
  }

  let remotes = ''
  try {
    remotes = git(['remote'])
  } catch {
    remotes = ''
  }
  if (!remotes.split(/\r?\n/).includes('origin')) {
    git(['remote', 'add', 'origin', `${repoUrl}.git`])
    console.log('已添加 remote origin')
  } else {
    git(['remote', 'set-url', 'origin', `${repoUrl}.git`])
  }

  // token 只在这一条命令里出现，不写进 .git/config
  const basic = Buffer.from(`x-access-token:${creds.token}`).toString('base64')
  try {
    execFileSync('git', ['-C', ROOT, '-c',
      `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`,
      'push', '-u', 'origin', 'main'], { stdio: 'inherit' })
    console.log(`\n已推送：${repoUrl}`)
  } catch {
    console.error('\npush 失败。常见原因：远端已有历史（先 pull --rebase）、或 token 没有 repo scope。')
    process.exit(1)
  }

  await publishRelease()
} else {
  console.log('[dry-run] 不会提交、不会推送、不会发 Release')
}

/**
 * 为当前版本创建 GitHub Release，并把 `dist/*.tgz` 作为 asset 上传。
 *
 * 正文取自 `CHANGELOG.md` 里 `## [<version>]` 到下一个 `## [` 之间的小节；
 * 没有那一节就退化成一行占位标题（`publish.mjs` 的第 7 条自检会在打包前就拦住）。
 * Release 已存在时跳过，不覆盖——避免把手工改过的正文冲掉。
 *
 * @returns {Promise<void>}
 */
async function publishRelease() {
  const version = pkg.version
  const tag = `v${version}`

  let body = ''
  const changelogPath = join(ROOT, 'CHANGELOG.md')
  if (existsSync(changelogPath)) {
    const text = readFileSync(changelogPath, 'utf8')
    const start = text.search(new RegExp(`^## \\[${version.replace(/\./g, '\\.')}\\]`, 'm'))
    if (start >= 0) {
      const rest = text.slice(start)
      const next = rest.slice(1).search(/^## \[/m)
      body = (next >= 0 ? rest.slice(0, next + 1) : rest).trim()
    }
  }
  if (body === '') console.warn(`\n⚠ CHANGELOG.md 里没有 ${version} 的小节，Release 正文只放标题`)

  const probe = await fetch(`https://api.github.com/repos/${me.login}/${repoName}/releases/tags/${tag}`, { headers })
  if (probe.status === 200) {
    console.log(`\nRelease ${tag} 已存在，跳过`)
    return
  }

  const created = await fetch(`https://api.github.com/repos/${me.login}/${repoName}/releases`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      tag_name: tag,
      target_commitish: 'main',
      name: tag,
      body: body || tag,
      draft: false,
      prerelease: false,
    }),
  })
  if (!created.ok) {
    console.error(`创建 Release 失败 HTTP ${created.status}：${(await created.text()).slice(0, 300)}`)
    return
  }
  const release = await created.json()
  console.log(`已创建 Release：${release.html_url}`)

  const tgz = join(ROOT, 'dist', `${pkg.name}-${version}.tgz`)
  if (!existsSync(tgz)) {
    console.warn(`没有找到 ${tgz}，先跑 scripts/publish.mjs 再发版`)
    return
  }
  const uploadUrl = String(release.upload_url).replace('{?name,label}', `?name=${encodeURIComponent(basename(tgz))}`)
  const uploaded = await fetch(uploadUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${creds.token}`,
      'Content-Type': 'application/gzip',
      'User-Agent': `${repoName}-publish`,
    },
    body: readFileSync(tgz),
  })
  if (uploaded.ok) {
    const asset = await uploaded.json()
    console.log(`已上传 asset：${asset.name}（${asset.size} bytes）`)
  } else {
    console.error(`上传 asset 失败 HTTP ${uploaded.status}：${(await uploaded.text()).slice(0, 200)}`)
  }
}

console.log('\n下一步：到 https://www.dsh.so/submit 粘贴仓库地址，跑检查后 Submit。')
