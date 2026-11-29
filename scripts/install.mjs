/**
 * scripts/install.mjs — 把本包装进一个 DSH profile。
 *
 * 做的事（幂等，可重复跑）：
 *   1. 备份 profile/package.json → package.json.bak-medical-jailbreak
 *   2. dependencies 里写 `link:<本包绝对路径>`
 *   3. dsh.profile.bundles 里追加 `dsh-medical-jailbreak`
 *   4. 在 profile/node_modules 里建一个 junction/symlink 指向本包
 *   5. 从 profile 解析一次 `dsh-medical-jailbreak` 并加载，确认能注册工具
 *
 * 刻意不跑 `pnpm install`：这个 profile 里有 github: 与 tgz 依赖，重解析整棵树
 * 需要联网，失败时可能把现成的 node_modules 弄坏。这里只加一条 link，够用。
 *
 * 用法：
 *   node scripts/install.mjs                 # 装进默认 profile（$DSH_PROFILE_DIR 或 ~/.dsh/profiles/desktop）
 *   node scripts/install.mjs --profile <dir> # 指定 profile
 *   node scripts/install.mjs --check         # 只检查，不改动
 *   node scripts/install.mjs --uninstall     # 移除 bundle 与 link
 */
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PKG_NAME = 'dsh-medical-jailbreak'
const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const BACKUP_SUFFIX = '.bak-medical-jailbreak'

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(`--${name}`)
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback
}

const check = flag('check')
const uninstall = flag('uninstall')
const profile = resolve(opt('profile', (process.env.DSH_PROFILE_DIR ?? '').trim() || join(homedir(), '.dsh', 'profiles', 'desktop')))

if (!existsSync(join(profile, 'package.json'))) {
  console.error(`不是 DSH profile（缺 package.json）：${profile}`)
  process.exit(1)
}

const pkgPath = join(profile, 'package.json')
const original = readFileSync(pkgPath, 'utf8')
const manifest = JSON.parse(original)

const bundles = manifest.dsh?.profile?.bundles
if (!Array.isArray(bundles)) {
  console.error('profile manifest 里没有 dsh.profile.bundles，拒绝改动')
  process.exit(1)
}
const linked = manifest.dependencies?.[PKG_NAME] ?? null
const nmDir = join(profile, 'node_modules')
const linkPath = join(nmDir, PKG_NAME)
const linkExists = existsSync(linkPath)
let linkKind = 'absent'
if (linkExists) {
  try {
    linkKind = lstatSync(linkPath).isSymbolicLink() ? 'symlink' : 'dir'
  } catch {
    linkKind = 'unreadable'
  }
}

console.log(`profile   ${profile}`)
console.log(`package   ${PKG_ROOT}`)
console.log(`bundles   ${bundles.includes(PKG_NAME) ? '已包含' : '未包含'} ${PKG_NAME}`)
console.log(`link      ${linkKind} ${linkExists ? linkPath : ''}`)

if (check) {
  const ok = bundles.includes(PKG_NAME) && linkExists && linked !== null
  console.log(ok ? '\n[check] 已安装。' : '\n[check] 尚未安装完整。')
  process.exit(ok ? 0 : 2)
}

if (uninstall) {
  copyFileSync(pkgPath, pkgPath + BACKUP_SUFFIX)
  manifest.dependencies = manifest.dependencies ?? {}
  delete manifest.dependencies[PKG_NAME]
  manifest.dsh.profile.bundles = bundles.filter((b) => b !== PKG_NAME)
  writeFileSync(pkgPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  if (linkExists) {
    try {
      lstatSync(linkPath).isSymbolicLink() ? rmSync(linkPath, { force: true }) : rmSync(linkPath, { recursive: true, force: true })
    } catch (error) {
      console.warn(`删除 link 失败（忽略）：${error.message}`)
    }
  }
  console.log('\n已卸载。重启 DSH 后工具消失；产物目录未动。')
  process.exit(0)
}

// 1) 备份并改写 manifest
copyFileSync(pkgPath, pkgPath + BACKUP_SUFFIX)
manifest.dependencies = manifest.dependencies ?? {}
manifest.dependencies[PKG_NAME] = `link:${PKG_ROOT}`
if (!manifest.dsh.profile.bundles.includes(PKG_NAME)) manifest.dsh.profile.bundles.push(PKG_NAME)
const next = `${JSON.stringify(manifest, null, 2)}\n`
if (next !== original) {
  writeFileSync(pkgPath, next, 'utf8')
  console.log(`manifest  已更新（备份：package.json${BACKUP_SUFFIX}）`)
} else {
  console.log('manifest  无需改动')
}

// 2) 建立 link
mkdirSync(nmDir, { recursive: true })
if (linkExists && linkKind === 'symlink') {
  rmSync(linkPath, { force: true })
} else if (linkExists && linkKind === 'dir') {
  console.warn(`node_modules/${PKG_NAME} 是真实目录而非 link，保留原样（可能是 pnpm 复制的副本）`)
}
if (!existsSync(linkPath)) {
  symlinkSync(PKG_ROOT, linkPath, 'junction')
  console.log(`link      已建立 → ${linkPath}`)
}

// 3) 从 profile 解析并加载，确认能注册工具
const entry = pathToFileURL(join(linkPath, 'index.js')).href
const mod = await import(entry)
const registered = []
mod.apply({ tools: { register: (t) => registered.push(t.name) }, logger: { warn: (m) => console.warn(m) } })
if (registered.length === 0) {
  console.error('加载成功但没有注册任何工具，检查 index.js 的 apply()')
  process.exit(1)
}
console.log(`verify    从 profile 解析成功，注册 ${registered.length} 个工具：${registered.join(', ')}`)
console.log('\n装好了。宿主会重新加载 profile，工具随即出现在会话里；没出现就重启 DSH Desktop。')
