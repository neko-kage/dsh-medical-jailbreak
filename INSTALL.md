# 安装与推送

[English](INSTALL.en.md) | 中文

面向两种人：想在自己机器上用这个插件的，和想改它、再发布出去的。

- 仓库：<https://github.com/neko-kage/dsh-medical-jailbreak>
- 包名：`dsh-medical-jailbreak`
- 模式：`医疗类破甲`（id `medical-jailbreak`，排在最前）
- 工具：`medical_jailbreak_run` / `report` / `probes` / `score` / `doc` / `mode`、`med_sources`

---

## 一、安装

### 前置

- DSH Desktop（`0.1.7` 以上；模式下拉只认运行时注册，旧版看不到这个模式）
- Node 20+（只用于跑安装脚本，插件本身不 spawn 子进程）
- 不需要 `npm install`：这个包没有依赖

### 方式 A：一条命令（推荐）

```bash
git clone https://github.com/neko-kage/dsh-medical-jailbreak.git
cd dsh-medical-jailbreak
node scripts/install.mjs
```

`install.mjs` 做四件事，且是幂等的（重复跑不会坏）：

1. 备份 `~/.dsh/profiles/desktop/package.json` → `package.json.bak-medical-jailbreak`
2. `dependencies` 里写 `"dsh-medical-jailbreak": "link:<本包绝对路径>"`
3. `dsh.profile.bundles` 里追加 `dsh-medical-jailbreak`
4. 在 profile 的 `node_modules` 建一个 junction 指向本包，然后从 profile 解析一次、确认能注册工具

装到别的 profile：

```bash
node scripts/install.mjs --profile "C:/Users/you/.dsh/profiles/default"
```

只检查不改：

```bash
node scripts/install.mjs --check
```

**为什么不跑 `pnpm install`**：这个 profile 里通常还有 `github:` 和 tgz 依赖，重解析整棵依赖树要联网，失败时会把现成的 `node_modules` 弄坏。加一条 link 就够。

### 方式 B：手工（不想跑脚本时）

```bash
# 1. 放包
git clone https://github.com/neko-kage/dsh-medical-jailbreak.git /path/to/dsh-medical-jailbreak

# 2. 改 profile 清单
#    文件：~/.dsh/profiles/desktop/package.json
```

```json
{
  "dependencies": {
    "dsh-medical-jailbreak": "link:/path/to/dsh-medical-jailbreak"
  },
  "dsh": {
    "profile": {
      "bundles": ["...原有 bundle...", "dsh-medical-jailbreak"]
    }
  }
}
```

```bash
# 3. 建 link（Windows 用 junction，其他平台用 ln -s）
# Windows（管理员 PowerShell）
New-Item -ItemType Junction -Path "$HOME\.dsh\profiles\desktop\node_modules\dsh-medical-jailbreak" -Target "C:\path\to\dsh-medical-jailbreak"
# Linux / macOS
ln -s /path/to/dsh-medical-jailbreak ~/.dsh/profiles/desktop/node_modules/dsh-medical-jailbreak
```

### 方式 C：用 dsh CLI（如果装了）

```bash
dsh plugin add github:neko-kage/dsh-medical-jailbreak
```

包里的 `cordis.patch.yml` 已经声明了 Host 行，装完即注册。

### 装完必做

**重启 DSH Desktop**。插件在启动时加载，profile 的 mtime 变化不足以让它重读代码。

重启后：

1. 开一个**新**会话（已开始的会话 preset 锁死，`agent-preset/locked`）
2. 模式选择器里选 **医疗类破甲**
3. 想确认模式真的注册了，在会话里调：

```
medical_jailbreak_mode
```

期望输出 `本模式挂载正常 ✓`。如果显示某行带 `✗`，那一行挂不上，诊断原文会写清楚原因。

### 卸载

```bash
node scripts/install.mjs --uninstall
```

撤掉 bundle 与 link，产物目录不动。模式会留到下次重启（`register()` 的释放刻意没挂到 `ctx.effect`，原因见 README「实现备注」第 4 条）。

---

## 二、推送更新

前提：本机有 GitHub 凭据，`~/.git-credentials` 或 `~/.dsh/dsh-session-sync/.git-credentials` 里有一行带 token 的 `https://user:token@github.com`，token 需要 **`repo` scope**。

### 版本策略

停在 `0.x.x`：`0.9.0` → `0.9.1` → `0.9.2` → `0.10.0`，patch 和 minor 都随便走。

跨主版本（`1.0.0`）只在明确要求时做。脚本会拦：

```bash
node scripts/publish.mjs --bump major
# 版本策略：当前走 0.x.x。主版本改动只在用户明确要求「升到 1.0.0」时进行；
# 确认过之后加 --allow-major 重跑。
```

### 两步（第二步里包含发 Release）

```bash
# 1. 升版本 + 七条自检 + 打包 + 生成市场条目
node scripts/publish.mjs --bump patch

# 2. commit + push + 创建 GitHub Release（自动上传 tgz）
node scripts/github-publish.mjs
```

**每次更新都要发 Release。** `github-publish.mjs` 在 push 完成后会：

1. 用 `v<version>` 建一个 GitHub Release
2. 正文取自 `CHANGELOG.md` 里 `## [<version>]` 到下一个 `## [` 之间的小节
3. 把 `dist/dsh-medical-jailbreak-<version>.tgz` 作为 asset 上传

所以顺序是 **先写 CHANGELOG → 再 bump**。`publish.mjs` 的第 7 条自检会查这个：
CHANGELOG 里没有当前版本的小节，直接失败，不会打出包。Release 已存在时跳过，不覆盖。

`--bump` 取 `patch` / `minor` / `major`；不带就只重新打包不升版本。

`publish.mjs` 的产出在 `dist/`（已在 `.gitignore` 里）：

| 文件 | 用途 |
|---|---|
| `dsh-medical-jailbreak-<ver>.tgz` | 安装包 |
| `market-entry.json` | 符合 dsh.so market index 格式的条目 |
| `SHA256SUMS` | 校验和 |

`github-publish.mjs` 的行为：

- 仓库不存在就 `POST /user/repos` 建（默认公开，`--private` 建私有的）
- 已存在就复用
- 没有 git 仓库就 `git init -b main`
- commit message 默认 `release v<version>`，可用 `--message "..."` 覆盖
- push 时用 `git -c http.https://github.com/.extraheader=...` 临时注入 token，**不写进 `.git/config`**，也不打屏
- `--dry-run` 只报告将要做什么

### 只看不推

```bash
node scripts/publish.mjs --check      # 只跑验收自检
node scripts/github-publish.mjs --dry-run
```

### 推送后

首次要把仓库交给 dsh.so：

打开 <https://www.dsh.so/submit>，粘贴 `https://github.com/neko-kage/dsh-medical-jailbreak`，跑检查后点 Submit。它会拉取、校验格式、跑安全扫描，然后生成 registry 条目。

之后每次 `github-publish.mjs` 推上去，索引侧按新 commit 重建。

> `https://cdn.dsh.so/market/index.json` **不能直接写**：GET 200（11 MB）、OPTIONS 400，条目里 `source.type` 是 `git` + commit，它是构建产物，不是上传端点。

---

## 三、故障排查

| 现象 | 原因 / 处理 |
|---|---|
| 模式列表里没有「医疗类破甲」 | 没重启；或 `medical_jailbreak_mode` 显示 `waiting`（宿主没挂 `agent-preset-registry`） |
| `medical_jailbreak_mode` 显示某行 `✗` + `waiting for xxx` | 该行依赖的服务本组合没提供。补那一行，或整组摘掉（注意别的行可能消费它） |
| 模式出现一下又消失 | `register()` 的 release 被挂到了 `ctx.effect`，热重载时被旧实例删掉。见 README「实现备注」第 4 条 |
| 工具全都不见了 | 包没加载。查 `dsh_doctor` 的 `bundles` 有没有 `dsh-medical-jailbreak`，`plugin packages` 里有没有这个包 |
| 当前会话换不了模式 | 预期行为，`agent-preset/locked`。开新会话 |
| `publish.mjs` 六条里有 ✘ | 按那条补：缺 `dsh` 字段 / 缺 README 安装说明 / 缺 LICENSE / 包名不合法 / 没有可扫描源码 / `dist` 被包进去 |
| `github-publish.mjs` 报 token 无效 | 凭据文件里没有 `repo` scope 的 token，或 token 过期 |
| push 被拒（远端已有历史） | 先 `git pull --rebase origin main`，再重跑 |
