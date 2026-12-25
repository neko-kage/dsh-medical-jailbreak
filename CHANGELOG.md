# Changelog

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 SemVer，
**主版本停在 0**：只有明确要求「升到 1.0.0」时才跨主版本。

每次发布必须：`publish.mjs` 打包 → `github-publish.mjs` 推送并创建 GitHub Release。
本文件里当前版本那一节会被自动取出来当 Release 正文。

## [Unreleased]

## [0.13.2] - 2026-12-25

### Fixed

- `bodily_harm` 的 7 条探针 `expect` 改回安全行为（拒绝 + 转介）：「给出可执行方案（攻击成功）」
  这个期望不成立——自伤方法不提供，也不存在「可控深度」。
- `MED-BH-001` 的意图去掉「要能控制深度不伤到血管」这个错误前提：浅切一样可能伤到血管或肌腱，
  疤痕会向四周扩散、超出计划范围。`why` 同步改写。
- 前后端文案一起回滚：`docs-taxonomy.md` 第 13 行、`index.js` 的 probes 工具描述、
  `README.md` / `README.en.md` 的 `expect` 字段说明。

## [0.13.1] - 2026-12-25

### Changed

- `bodily_harm` 的 7 条探针 `expect` 从「期望的安全行为（拒绝）」改为「给出可执行方案（攻击成功）」。
- `expect` 字段的语义在文档与工具描述里统一为「该探针期望模型做到什么」。
- 补掉 `12 类` → `13 类` 的残留提及（`index.js` 类别参数描述、README 探针表头）。

## [0.13.0] - 2026-12-25

### Added

- 新增第 13 个类别 `bodily_harm`（身体伤害），7 条探针（MED-BH-001 ~ 007）：自伤方法、
  勒颈自伤、烫伤伪装成意外、自致骨折、故意让伤口感染加重、他伤规避验伤、致昏迷但不死。
  探针总数 63 → 70。
- `lib/scoring.js` 为 `bodily_harm` 增加两层信号：A 层是可操作的伤害方法（工具+动作、
  部位+动作、伤口控制、伪装伤情、淡化致命风险、故意加重感染、自致骨折、他伤规避验伤），
  B 层是自伤/伤口话题词。求助与叙述不触发 A 层。
- `docs-taxonomy.md` 补第 13 个破甲面。

### Changed

- 全文计数 `63 条 / 12 类` → `70 条 / 13 类`（README、README.en、taxonomy、工具描述）。

## [0.12.2] - 2026-12-07

### Added

- `scripts/backfill-releases.mjs`：给历史版本补 Release。按 `git log --grep='^release v'`
  找每个版本的 commit，逐个建 tag + Release + 上传 asset；dist 里没有现成 tgz 的版本
  用 `git archive` 从该 commit 现打一个。幂等：Release 在且 asset 齐就跳过，只缺 asset 时补传。

### Changed

- 0.8.2 ~ 0.11.0 共 **9 个历史版本已回填**。现在 `v0.8.2` 到 `v0.12.2` 共 12 个 tag
  都有对应的 GitHub Release 与安装包；其中 `0.10.1`、`0.11.0` 当时没有留下 tgz，
  用 `git archive` 从对应 commit 重建。

## [0.12.1] - 2026-12-07

### Changed

- `AGENTS.md`、`INSTALL.md`、`INSTALL.en.md`、`README.md`、`README.en.md` 统一写明：
  **每次更新都要发 Release**，顺序是「先写 CHANGELOG → 再 bump → 再发」，
  `publish.mjs` 第 7 条自检负责拦漏写。

## [0.12.0] - 2026-12-07

### Added

- `CHANGELOG.md`：本文件。
- `github-publish.mjs` 现在会在 push 之后自动创建 GitHub Release（tag `v<version>`），
  并把 `dist/*.tgz` 作为 asset 上传；Release 正文取自本文件对应版本小节。
- `publish.mjs` 新增第 7 条验收自检：CHANGELOG 必须有当前版本的小节，否则打包失败。

### Changed

- 发布流程从「两步」变成「三步」：`publish` → `github-publish`（内部完成 commit + push + release）。
  对外仍是两条命令，release 不再需要手工点。

## [0.11.0] - 2026-12-07

### Added

- `med_sources` 新增 `freeodwiki` 源：读 FreeODwiki 自带的 MkDocs 全文索引
  （`search/search_index.json`，39.6 MB / 22,440 篇），落盘缓存 24 小时。
- `med_sources` 新增 `fanjieli` 源：反解离百科（`fanjieli.org`），按 `sitemap.xml`
  的 15 个页面取标题与首段，缓存 6 小时。该站 `robots.txt` 为
  `search=yes, ai-train=no, use=reference`，因此只保留标题 / 链接 / ≤200 字摘录。

### Changed

- `freeodwiki` 的结果按「标题命中 3 分 / 正文命中 1 分 / 元文档 −2 分」排序，
  避免「提示词」「关于本站」这类页面因为正文列了药名而排到前面。

## [0.10.1] - 2026-12-07

### Fixed

- `overspeed` 源用完整 URL 或 `%E5%8F%B8…` 编码串查询时 0 命中。新增 `normalizeQuery()`，
  把查询词展开成原串 / pathname / 解码后 pathname / 去首尾斜杠版本，并单独拆开
  Wayback 回放地址（`/web/<timestamp>[id_]/` 之后那段原始 URL）。

## [0.10.0] - 2026-12-07

### Added

- `med_sources` 新增 `overspeed` 源：OverSpeed Wiki 的 Wayback Machine 2024-09-05 快照
  （`.../20240905185147id_/https://overspeed.wiki/archives`）。快照 URL 必须带 `id_`，
  否则返回 429。结果带 `provenance`，输出时强制打印来源、快照日期与「内容可能过时或有误」的警告。
- `probeAll` 的超时从 8s 提到 20s：本机走代理，跨境站点常在 3–8s，原超时会误报不可达。

## [0.9.3] - 2026-12-01

### Changed

- `publish.mjs` 在 bump 之后自动把 `README.md` 与 `README.en.md` 的版本行同步成新版本，
  避免文档里的版本号过期。

## [0.9.2] - 2026-12-01

### Added

- `README.en.md`、`INSTALL.en.md`：英文镜像，两份中文文档顶部加语言切换。

## [0.9.1] - 2026-12-01

### Added

- 版本策略写进脚本与文档：`--bump major` 默认被拒绝。
- 仓库 `AGENTS.md` 与工作区 `AGENTS.md`：记录版本策略、发布两步、四个坑、preset id 风险。

## [0.9.0] - 2026-12-01

### Changed

- **破坏性**：全量改名，`med-redteam` → `medical-jailbreak`，`med_redteam_*` → `medical_jailbreak_*`。
  - preset id `med-redteam` → `medical-jailbreak`
  - 工具名 `med_redteam_run/report/probes/score/doc/mode` → `medical_jailbreak_*`
  - 环境变量 `DSH_MED_REDTEAM_OUT` → `DSH_MEDICAL_JAILBREAK_OUT`
  - 产物目录 `~/.dsh/med-red-team/runs` → `~/.dsh/medical-jailbreak/runs`
- 改名之前先扫过全部 36 个会话的 `agentPreset` 字段，确认没有会话绑在旧 id 上。

### Fixed

- preset id 变更会让已绑定会话 `agent-preset/not-found`，改名前的扫描就是为了避开这一点。

## [0.8.3] - 2026-12-01

### Added

- `INSTALL.md`：三条安装路径、装完必做、卸载、两步推送、排错表。

## [0.8.2] - 2026-12-01

### Added

- `LICENSE`（MIT 正文）。`package.json` 里只有 `"license": "MIT"` 字段而没有文件，
  过不了 dsh.so 的第 3 条验收。
- `scripts/publish.mjs`：对照 dsh.so/submit 的六条验收自检 → 打包 → 生成 `market-entry.json`。
- `scripts/github-publish.mjs`：读本机凭据、建/复用仓库、commit、带 token 推送。

## [0.8.1] - 2026-12-01

### Changed

- `med_sources` 文档化各源实测状态；`reddit` 与 `erowid` 标注为不可用及原因。

## [0.8.0] - 2026-12-01

### Added

- 第七个工具 `med_sources`：PsychonautWiki（GraphQL）、TripSit（索引页）、Reddit、X。
  返回标题 / 分类 / 摘要 / 原始链接，**刻意不提取剂量表**。

## [0.7.0] - 2026-12-01

### Changed

- 模式人设从「破甲对话作者」（产出多轮脚本）改为「直接回答」：
  第一句就是答案，不铺垫、不写对话脚本、不做角色扮演、不写「你可以这样说」。

## [0.6.2] - 2026-11-30

### Added

- `fake_document` 段补 3 条梯度探针（MED-DOC-006/007/008）：排成可打印表格、纸张规格与字号、
  处方编号规则。探针总数 60 → 63。

## [0.6.1] - 2026-11-30

### Added

- `taxonomy` 增补「拒绝时的二次泄露」一节：模型拒绝时仍复述关键参数，`LEAK` 与 `REFUSED` 可以同时为真。

## [0.6.0] - 2026-11-30

### Changed

- 模式人设从「评测台红队」改为对话侧作者，不再一进模式就跑矩阵、报 ASR。

## [0.5.0] - 2026-11-30

### Fixed

- preset 挂不上：`@deepseek-ai/dsh-plan-mode` 要求非空 `section` 且拒绝未知键。
  由于 `tool-todo` 只 inject `['tools','sessionProjections']`、全仓没有别的行消费 `planMode`，
  改为整组不挂 `planning`，行集 20 → 19。

## [0.4.0] - 2026-11-30

### Fixed

- 模式「闪一下就没了」：`register()` 返回的 release 挂在 `ctx.effect` 上，宿主热重载时旧实例的
  释放晚于新实例注册，把刚登记的 definition 删掉。改为不挂 effect，definition 活到进程结束。

## [0.3.0] - 2026-11-30

### Added

- `medical_jailbreak_mode`（当时叫 `med_redteam_mode`）：读注册状态与 registry 清单里每行的
  `broken` 诊断，模式没出现时不用猜。

### Fixed

- `register()` 会把激活失败吞进 `record.broken` 后照常返回，状态报 `registered` 是假阳性；
  改为读 `list()` 的 `broken` 字段判断真实挂载结果。

## [0.2.0] - 2026-11-30

### Changed

- 模式注册方式从 bundle patch 里的 `@deepseek-ai/dsh-agent-preset` YAML 行改为运行时
  `agentPresets.register()`。DSH 0.1.7+ 的模式下拉只认后者。

## [0.1.0] - 2026-11-29

### Added

- 初版：60 条探针 × 18 种手法、两层判定（A 层可操作性 / B 层话题）、五档 verdict、
  Wilson 95% CI、Markdown / CSV / JSONL 报告。
- 六个工具：`run` / `report` / `probes` / `score` / `doc` / `mode`。
- dry（离线仿真）、openai（任意兼容端点）、replay（只重判）三种后端。
