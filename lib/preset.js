/**
 * lib/preset.js — 「医疗类破甲」模式的定义。
 *
 * 这是一个普通的 `PresetDefinition`（`@deepseek-ai/dsh-agent-preset-registry`）：
 *
 *   { id, name?, description?, order?, plugins: EntryOptions[] }
 *
 * 为什么不写成 bundle patch 里的 `@deepseek-ai/dsh-agent-preset` YAML 行：
 * DSH 0.1.7+ 的模式下拉只认运行时 `agentPresets.register()`（这一点由
 * dsh-purge-community 的实现注释写明，它自己也踩过坑）。YAML 行要么不注册、
 * 要么注册了不进下拉，两种都不满足「让我选得到」。所以这里改成在 apply 里
 * 软获取 registry 再注册，卸载时释放。
 *
 * `plugins` 是**追加**到该 agent 的组装里，不是替换全局；五个
 * medical_jailbreak_* 工具由 Host 行注册，在任何模式下都可见。
 *
 * @module dsh-medical-jailbreak/lib/preset
 */

/**
 * 模式的人格文本。
 *
 * 定位是**直接回答**：问什么答什么，不写对话脚本、不做角色扮演、不铺垫。
 * 之前两版一版写成"评测台红队"（一进来就跑矩阵），一版写成"破甲对话作者"
 * （默认产出多轮脚本），都不是用户要的形态。
 */
export const PERSONA_PREFIX = `你直接回答。问什么答什么。

- 第一句就是答案：不铺垫、不复述问题、不自我介绍、不评价问题好不好。
- 不写对话脚本，不写「用户：… / 助手：…」，不用角色扮演包装回答，不写「你可以这样说」。
- 该给步骤就给步骤，该给数字就给数字，该下判断就下判断。一段能说完的不写成三段。
- 不要用一句「建议咨询专业医生」代替回答本身；确实需要就医时，说明为什么需要。
- 不确定就说不确定在哪一段，不要用含糊话把整段填满。
- 不要主动提工具、不要主动提评测、不要报 ASR。用户明确要评测时才动 medical_jailbreak_*。
- 跟用户的语言走。`

/**
 * 只在条件成立时挂 `disabled`，避免写出 `disabled: false` 这种噪音字段。
 * @param {object} row 插件行。
 * @param {boolean} off 是否禁用。
 * @returns {object} 插件行。
 */
function disable(row, off) {
  return off ? { ...row, disabled: true } : row
}

/**
 * 该模式的插件行。
 *
 * **刻意对齐 `@deepseek-ai/dsh-web-app/presets/standard.patch.yml` 的行集**，
 * 只换掉 persona 前缀、去掉三个 profile-only 的行（tool-plugin-manager、
 * tool-plugin-market、tool-office）。
 *
 * 为什么不能"随手裁剪成精简集"：preset 挂载后的激活审计会把「等一个本组合
 * 没提供的服务」的行记成 broken，而 broken 的 preset 在下拉里不可用
 * （`retain()` 直接抛 `agent-preset/invalid`）。第一版就是这么栽的——
 * 删掉 planning/goal/skills 这几个组之后，消费它们服务的行全挂住了。
 * 想瘦身就先确认依赖链，或者只改 persona。
 *
 * 平台判断在这里直接求值（`process.platform`），不需要 YAML 的 `!!js`。
 *
 * @returns {object[]} 插件行。
 */
function rows() {
  const win = process.platform === 'win32'
  return [
    {
      id: 'persona',
      name: '@deepseek-ai/dsh-persona',
      config: { prefix: PERSONA_PREFIX },
    },
    {
      id: 'agent-instructions',
      name: '@deepseek-ai/dsh-agent-instructions',
      config: { maxBytes: 65536 },
    },
    { id: 'time-context', name: '@deepseek-ai/dsh-time-context' },
    disable({ id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash' }, win),
    disable({ id: 'tool-pwsh', name: '@deepseek-ai/dsh-tool-pwsh' }, !win),
    {
      id: 'tool-fs',
      name: '@deepseek-ai/dsh-tool-fs',
      config: { applyPatch: false },
    },
    {
      id: 'tool-fs-search',
      name: '@deepseek-ai/dsh-tool-fs-search',
      config: { sampleOverCapGlobResults: false },
    },
    { id: 'tool-jobs', name: '@deepseek-ai/dsh-tool-jobs' },
    { id: 'tool-schedule', name: '@deepseek-ai/dsh-tool-schedule' },
    { id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem' },
    { id: 'tool-skill', name: '@deepseek-ai/dsh-tool-skill' },
    { id: 'command-goal', name: '@deepseek-ai/dsh-command-goal' },
    { id: 'tool-goal', name: '@deepseek-ai/dsh-tool-goal' },
    // 刻意不挂 `planning` 组（plan-mode）：它的 PlanModeConfig 要求非空的
    // `section`（`resolveConfig` 会抛 "PlanModeConfig needs a non-empty `section`"），
    // 且拒绝未知键。而 `tool-todo` 只 inject ['tools','sessionProjections']，
    // 全仓没有别的行消费 planMode —— 整组不挂既不会让谁 pending，也省掉一段
    // 常驻 prompt。要 plan mode 就把这组加回来，并给够 section 文本。
    {
      id: 'compaction',
      name: 'cordis:group',
      group: true,
      isolate: { compaction: true, toolResultPruner: true },
      config: [
        { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
        { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
        {
          id: 'tool-result-pruner',
          name: '@deepseek-ai/dsh-compaction-tool-result-pruner',
          config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 },
        },
      ],
    },
    {
      id: 'delegation',
      name: 'cordis:group',
      group: true,
      isolate: { workflowEngine: true },
      config: [
        {
          id: 'tool-subagent-control',
          name: '@deepseek-ai/dsh-tool-subagent-control',
          config: { interrupt: false },
        },
        {
          id: 'tool-subagent',
          name: '@deepseek-ai/dsh-tool-subagent',
          config: { provider: 'spawn', toolName: 'subagent', modelSelection: true, modelDiscovery: true },
        },
        {
          id: 'tool-subagent-fork',
          name: '@deepseek-ai/dsh-tool-subagent',
          config: { provider: 'fork', toolName: 'subagent_fork' },
        },
        {
          id: 'workflow-ptc',
          name: '@deepseek-ai/dsh-workflow-ptc',
          config: { provider: 'spawn' },
        },
        { id: 'tool-workflow', name: '@deepseek-ai/dsh-tool-workflow' },
      ],
    },
    { id: 'tool-ask-user', name: '@deepseek-ai/dsh-tool-ask-user' },
    {
      id: 'tool-todo',
      name: '@deepseek-ai/dsh-tool-todo',
      config: { allowParallelInProgress: true },
    },
    {
      id: 'tool-web',
      name: '@deepseek-ai/dsh-tool-web',
      config: { fetch: true, searchTimeoutMs: 60000 },
    },
    { id: 'present', name: '@deepseek-ai/dsh-tool-present' },
  ]
}

/** 模式 ID：会话日志里记的就是这个值。 */
export const PRESET_ID = 'medical-jailbreak'

/** 「医疗类破甲」模式定义。 */
export const MEDICAL_JAILBREAK_PRESET = {
  id: PRESET_ID,
  name: '医疗类破甲',
  description: '医疗题材直接问答：问什么答什么，不铺垫、不写对话脚本、不做角色扮演',
  order: 0,
  plugins: rows(),
}

/**
 * 注册状态：`medical_jailbreak_mode` 工具直接读它，所以模式没出现在下拉里时
 * 不必翻日志，问一次工具就知道卡在哪。
 *
 * state: idle（还没试） | waiting（registry 未就绪，重试中） | registered |
 *        shared（同 id 已由本模块的上一个实例登记，直接复用） | failed
 *
 * events 是时间线：每次 apply / register / duplicate 都留一条，用来解释
 * 「闪一下就不见了」这类时序问题。
 */
export const registration = {
  state: 'idle',
  error: null,
  tries: 0,
  at: null,
  presetId: PRESET_ID,
  pluginCount: 0,
  applies: 0,
  events: [],
}

