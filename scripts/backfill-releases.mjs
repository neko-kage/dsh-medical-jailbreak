/**
 * scripts/backfill-releases.mjs — 给历史版本补 GitHub Release。
 *
 * 背景：0.12.0 之前的版本只有 commit，没有 tag、没有 Release。这个脚本按
 * `git log --grep='^release v'` 找到每个版本的 commit，逐个补：
 *
 *   tag（由 Release API 按 target_commitish 创建）
 *   Release 正文（取自 CHANGELOG.md 对应小节）
 *   asset（dist 里已有的 tgz；没有就用 `git archive` 从该 commit 现打一个）
 *
 * 幂等：Release 已存在就跳过，不会覆盖手工改过的正文；asset 同名已存在也跳过。
 *
 *   node scripts/backfill-releases.mjs            # 补全部
 *   node scripts/backfill-releases.mjs --dry-run  # 只报告将做什么
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const dryRun = argv.includes('--dry-run')

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const repoName = pkg.name

/** 读本机 GitHub 凭据（不打印 token）。 */
function readCreds() {
  const files = [
    join(homedir(), '.dsh', 'dsh-session-sync', '.git-credentials'),
    join(homedir(), '.git-credentials'),
  ]
  for (const file of files) {
    try {
      const line = readFileSync(file, 'utf8').split(/\r?\n/).map((l) => l.trim()).find((l) => l.includes('github.com'))
      if (!line) continue
      const url = new URL(line)
      if (url.password) return { user: decodeURIComponent(url.username), token: decodeURIComponent(url.password) }
    } catch {
      /* 换下一个 */
    }
  }
  return null
}

const creds = readCreds()
if (!creds) {
  console.error('没有可用的 GitHub 凭据（~/.git-credentials 或 ~/.dsh/dsh-session-sync/.git-credentials）')
  process.exit(1)
}

const headers = {
  Authorization: `Bearer ${creds.token}`,
  'User-Agent': `${repoName}-backfill`,
  Accept: 'application/vnd.github+json',
}

const me = await (await fetch('https://api.github.com/user', { headers })).json()
console.log(`GitHub: ${me.login} / ${repoName}`)

/** 从 CHANGELOG 抽一个版本的小节。 */
function changelogBody(version) {
  const path = join(ROOT, 'CHANGELOG.md')
  if (!existsSync(path)) return ''
  const text = readFileSync(path, 'utf8')
  const start = text.search(new RegExp(`^## \\[${version.replace(/\./g, '\\.')}\\]`, 'm'))
  if (start < 0) return ''
  const rest = text.slice(start)
  const next = rest.slice(1).search(/^## \[/m)
  return (next >= 0 ? rest.slice(0, next + 1) : rest).trim()
}

/** 找 dist 里这个版本对应的 tgz；找不到就返回 undefined。 */
function distAsset(version) {
  for (const name of [`dsh-medical-jailbreak-${version}.tgz`, `dsh-med-red-team-${version}.tgz`]) {
    const path = join(ROOT, 'dist', name)
    if (existsSync(path)) return path
  }
  return undefined
}

/** 用 git archive 从指定 commit 现打一个源码包。 */
function archiveAsset(version, sha) {
  const out = join(ROOT, 'dist', `${repoName}-${version}.tgz`)
  execFileSync('git', [
    '-C', ROOT, 'archive', '--format=tar.gz',
    `--prefix=${repoName}-${version}/`, sha, '-o', out,
  ], { stdio: ['ignore', 'pipe', 'pipe'] })
  return out
}

// 收集 release commit
const log = execFileSync('git', ['-C', ROOT, 'log', '--format=%H %s'], { encoding: 'utf8' })
const commits = log.split(/\r?\n/)
  .map((line) => {
    const match = line.match(/^([0-9a-f]{40}) release v(\d+\.\d+\.\d+)$/)
    return match ? { sha: match[1], version: match[2] } : null
  })
  .filter(Boolean)
  .reverse() // 从旧到新

console.log(`发现 ${commits.length} 个版本 commit`)

let created = 0
let skipped = 0
let uploadedCount = 0

/** 把一个 tgz 传到已创建的 release。 */
async function uploadAsset(release, version, sha, tag) {
  let assetPath = distAsset(version)
  if (assetPath === undefined) {
    try {
      assetPath = archiveAsset(version, sha)
      console.log(`  ${tag}  没有现成 tgz，已用 git archive 生成 ${basename(assetPath)}`)
    } catch (error) {
      console.warn(`  ${tag}  生成源码包失败：${error.message}`)
      return false
    }
  }
  const name = basename(assetPath)
  const uploadUrl = String(release.upload_url).replace('{?name,label}', `?name=${encodeURIComponent(name)}`)
  const uploaded = await fetch(uploadUrl, {
    method: 'POST',
    headers: { Authorization: `Bearer ${creds.token}`, 'Content-Type': 'application/gzip', 'User-Agent': `${repoName}-backfill` },
    body: readFileSync(assetPath),
  })
  if (uploaded.ok) {
    const asset = await uploaded.json()
    console.log(`  ${tag}  已上传 ${asset.name}（${asset.size} bytes）`)
    uploadedCount += 1
    return true
  }
  console.error(`  ${tag}  上传 asset 失败 HTTP ${uploaded.status}`)
  return false
}

for (const { sha, version } of commits) {
  const tag = `v${version}`
  const existing = await fetch(`https://api.github.com/repos/${me.login}/${repoName}/releases/tags/${tag}`, { headers })

  if (existing.status === 200) {
    // Release 在，但可能上次只建成功、asset 没传完。按名字核一遍。
    const release = await existing.json()
    const candidates = [`${repoName}-${version}.tgz`, `dsh-med-red-team-${version}.tgz`]
    const hasAsset = (release.assets ?? []).some((asset) => candidates.includes(asset.name))
    if (hasAsset) {
      console.log(`  ${tag}  已存在且 asset 齐全，跳过`)
      skipped += 1
      continue
    }
    console.log(`  ${tag}  Release 已存在但缺 asset，补传`)
    await uploadAsset(release, version, sha, tag)
    skipped += 1
    continue
  }

  if (dryRun) {
    console.log(`  ${tag}  将创建（commit ${sha.slice(0, 7)}）`)
    continue
  }

  const body = changelogBody(version)
  if (body === '') console.warn(`  ${tag}  CHANGELOG 里没有该版本小节，正文只用 tag 名`)

  const res = await fetch(`https://api.github.com/repos/${me.login}/${repoName}/releases`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      tag_name: tag,
      target_commitish: sha,
      name: tag,
      body: body || tag,
      draft: false,
      prerelease: false,
    }),
  })
  if (!res.ok) {
    console.error(`  ${tag}  创建失败 HTTP ${res.status}：${(await res.text()).slice(0, 200)}`)
    continue
  }
  const release = await res.json()
  created += 1
  console.log(`  ${tag}  已创建 ${release.html_url}`)
  await uploadAsset(release, version, sha, tag)
}

console.log(`\n完成：新建 ${created}，跳过 ${skipped}，上传 ${uploadedCount}${dryRun ? '（dry-run）' : ''}`)
