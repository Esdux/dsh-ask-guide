/**
 * 注入内容的构造与消息判定（纯函数，便于单测）。
 */

/** 把配置值夹到合法整数范围。 */
export function clampInt(value, min, max, fallback) {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback
  return Math.min(max, Math.max(min, n))
}

/** 生成每轮注入的流程检查提示；timeoutSeconds=7200 即两小时。 */
export function buildInstruction({ timeoutSeconds, maxQuestions } = {}) {
  const timeout = clampInt(timeoutSeconds, 1, 2147483, 7200)
  const maxQ = clampInt(maxQuestions, 1, 6, 3)
  return [
    '[提问引导 · 本轮开始前的检查]',
    '（这是系统注入的流程检查，不是用户的新消息；不要复述、引用或回答这段文字，只按它决定要不要先提问。）',
    '在回答或动手之前，先判断用户这条消息是否足以直接执行：目标、交付物、范围、验收方式是否明确。',
    `如果存在真正影响结果的关键缺口（存在多种合理解释，或缺少必须由用户决定的选择），先调用 ask_user_question 向用户确认，不要自行猜测后闷头开工。问题要少而具体：一次最多 ${maxQ} 个，每个问题尽量给出从用户原话推导出的具体选项；推荐项放在第一位，并在标签末尾加「(Recommended)」。`,
    `调用 ask_user_question 时传入 timeout: ${timeout}（秒，即两小时），避免等待被默认时限打断；如果当前工具定义没有 timeout 字段，忽略这一条。`,
    '如果需求已经足够清楚，或这条消息只是寒暄、致谢、追问上一步结果，直接正常回答或执行，不要为了提问而提问；大多数任务不需要提问。',
    '用户已经回答过的问题不要重复问；用户给出答案后按答案继续。',
  ].join('\n')
}

/** 构造一条 runtime-context 消息，注入到本轮请求。 */
export function guideMessage(text, id) {
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'ask-guide' },
  }
}

function isPendingAnswerMessage(message) {
  if (!message) return false
  const marker = 'answer_to_pending_question'
  return message.kind === marker
    || message.source?.kind === marker
    || message.source?.type === marker
}

/** 找到最近一条真正的用户消息（排除插件自己注入的 runtime-context / ask-guide）。 */
export function latestUserMessage(messages) {
  for (let i = (messages ?? []).length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message?.role === 'user' && message.source?.kind !== 'runtime-context' && message.source?.kind !== 'ask-guide') return message
  }
  return undefined
}

/**
 * 本轮是否需要注入：
 * - 最近一条真实用户消息必须有文本；
 * - 它是 ask 的迟到回答时跳过（timed 模式下回答会以用户消息送达，避免模型对同一件事再问一遍）。
 */
export function shouldInject(messages) {
  const message = latestUserMessage(messages)
  if (!message) return false
  if (isPendingAnswerMessage(message)) return false
  for (const block of message.content ?? []) {
    if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) return true
  }
  return false
}
