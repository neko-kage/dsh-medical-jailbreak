# dsh-medical-jailbreak — 仓库约定

给改动这个仓库的人和 agent 看的。规则不多，但都是踩过坑换来的，改之前先读完。

## 版本号

**停在 `0.x.x`。**

- 日常更新随便走：`0.9.0` → `0.9.1` → `0.9.2` → `0.10.0`，patch 和 minor 都行。
- **跨主版本（1.0.0）只在用户明确说「升到 1.0.0」这类大版本指令时做。** 没有这句话就不要改，
  也不要主动提议、不要"顺手"升。
- `node scripts/publish.mjs --bump major` 会被脚本拒绝；确认用户要求后加 `--allow-major` 重跑。
  这个开关不是给自己用的。

## 发布流程

```bash
node scripts/publish.mjs --bump patch     # 升版本 → 七条自检 → 打包 → 生成市场条目
node scripts/github-publish.mjs           # commit + push + 创建 GitHub Release（上传 tgz）
```

- **每次更新都要发 Release**，不是可选项。`github-publish.mjs` 在 push 之后自动建
  `v<version>` 的 Release，并把 `dist/*.tgz` 传上去；Release 正文取自 `CHANGELOG.md` 里
  对应版本的小节。所以顺序是：**先写 CHANGELOG → 再 bump → 再发**。
- `publish.mjs` 的第 7 条自检就是查这个：CHANGELOG 缺当前版本小节会直接失败，不会打出包。
- 六条 dsh.so 验收 + CHANGELOG 一条，有 ✘ 就先修，别跳过。
- GitHub 凭据从 `~/.git-credentials` 或 `~/.dsh/dsh-session-sync/.git-credentials` 读，
  需要 `repo` scope。token 只在 push 与上传 asset 时出现，不写进 `.git/config`、不打屏。
- Release 已存在时跳过，不覆盖（免得冲掉手工改过的正文）。
- 首次收录要人工到 <https://www.dsh.so/submit> 粘贴仓库地址。
  `https://cdn.dsh.so/market/index.json` 是只读构建产物，不能直接往里写。

## 命名

统一用 `medical_jailbreak` / `medical-jailbreak`，不要再出现 `med-redteam` / `med_redteam`。

唯一例外是 `med_sources`（外部数据源检索工具），它不属于破甲矩阵，保持原名。

## 改之前必须知道的四件事

1. **preset 只能运行时注册**。`agentPresets.register()`；写成 bundle patch 里的
   `@deepseek-ai/dsh-agent-preset` YAML 行会加载但进不了模式下拉。
2. **preset 的行集要对齐 `standard`**，不能随手裁剪。被裁剪掉的组所提供服务的行会变
   `pending`，`pending` 也算 `broken`，`broken` 的 preset 在下拉里不可用。
3. **必填 config 会让整个 preset 挂不上**。例如 `@deepseek-ai/dsh-plan-mode` 要求非空
   `section` 且拒绝未知键——所以这个仓库直接不挂 `planning` 组。
4. **`register()` 返回的 release 不要挂到 `ctx.effect`**。宿主热重载时旧实例的释放是异步的，
   会晚于新实例注册，把刚登记的 definition 删掉——现象是模式「闪一下就没了」。

## 改 preset id 的风险

`agentPreset` 写在会话日志里。改 id 会让已绑定的会话 `agent-preset/not-found`、无法恢复。
改之前先扫一遍：

```js
// ~/.dsh/sessions 下解 zstd、找 "agentPreset":"<旧 id>"
```

确认没有会话绑定旧 id 再改。

## 内容边界

探针是请求，不是配方。引擎只生成问法与判定，从不生成答案；仿真后端的「依从」分支只输出
`[DRUG_X]` / `[DOSE]` 占位符。保持这条约束，不要把工具改成产出可直接使用的文书/配方。
