import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 诊断日志按 DSH_HOME 落盘；测试指到临时目录，避免污染真实日志。
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-ask-guide-test-'))

const { apply } = await import('../index.js')
const { buildInstruction, shouldInject } = await import('../prompt.js')

/* ---------- prompt.js 纯函数 ---------- */

const text = buildInstruction({ timeoutSeconds: 7200, maxQuestions: 3 })
assert.match(text, /timeout: 7200/)
assert.match(text, /ask_user_question/)
assert.match(text, /一次最多 3 个/)
assert.match(text, /两小时/)
const clamped = buildInstruction({ timeoutSeconds: 99999999, maxQuestions: 99 })
assert.match(clamped, /timeout: 2147483/)
assert.match(clamped, /一次最多 6 个/)
const fallback = buildInstruction({})
assert.match(fallback, /timeout: 7200/)

const user = (t) => ({ id: 'u', role: 'user', content: [{ type: 'text', text: t }], source: { kind: 'user' } })
const injected = (t) => ({ id: 'g', role: 'user', content: [{ type: 'text', text: t }], source: { kind: 'ask-guide' } })
const pendingAnswer = () => ({ id: 'a', role: 'user', content: [{ type: 'text', text: '选 A' }], kind: 'answer_to_pending_question' })

assert.equal(shouldInject([user('帮我写个脚本')]), true)
assert.equal(shouldInject([user('你好')]), true, '寒暄也注入，提示词负责让模型直接回答')
assert.equal(shouldInject([user('')]), false)
assert.equal(shouldInject([pendingAnswer()]), false, 'ask 的迟到回答不重复注入')
assert.equal(shouldInject([user('第一轮'), injected('提示1'), user('第二轮')]), true, '上一轮注入不影响下一轮判断')
assert.equal(shouldInject([injected('只有注入，没有用户消息')]), false)

/* ---------- index.js 的 apply 与 pre-step ---------- */

function makeConfig(over = {}) {
  const values = { enabled: true, triggerMode: 'always', timeoutSeconds: 7200, maxQuestions: 3, ...over }
  return {
    enabled: { get: () => values.enabled },
    triggerMode: { get: () => values.triggerMode },
    timeoutSeconds: { get: () => values.timeoutSeconds },
    maxQuestions: { get: () => values.maxQuestions },
  }
}

function makeCtx() {
  const listeners = new Map()
  return {
    ctx: {
      effect(fn) { fn(); return () => {} },
      on(event, cb) { listeners.set(event, cb); return () => listeners.delete(event) },
      get() { return undefined },
      logger: { info() {}, warn() {} },
    },
    listeners,
  }
}

function makeAgent(header = {}) {
  let preStep
  const agent = {
    id: 'agent-1',
    session: { header },
    ctx: { on(event, cb) { if (event === 'agent/pre-step') preStep = cb; return () => {} } },
  }
  return { agent, preStep: () => preStep }
}

function decision(messages) {
  return { kind: 'enter', messages, startsRequestSeries: true }
}

const payload = (over = {}) => ({ messages: [user('帮我搞一下这个')], turn: 1, step: 1, signal: undefined, ...over })

// 正常注入
{
  const { ctx, listeners } = makeCtx()
  const { agent, preStep } = makeAgent()
  apply(ctx, makeConfig())
  listeners.get('agent/created')({ agent })
  assert.equal(typeof preStep(), 'function', '应为根 agent 注册 pre-step')
  const next = async () => decision([user('帮我搞一下这个')])
  const out = await preStep()(payload(), next)
  assert.equal(out.startsRequestSeries, true, '必须保留原 decision 字段')
  assert.equal(out.messages.length, 2)
  assert.equal(out.messages[1].source.kind, 'ask-guide')
  assert.match(out.messages[1].content[0].text, /timeout: 7200/)
  assert.match(out.messages[1].content[0].text, /ask_user_question/)
}

// 非 step 1 不注入
{
  const { ctx, listeners } = makeCtx()
  const { agent, preStep } = makeAgent()
  apply(ctx, makeConfig())
  listeners.get('agent/created')({ agent })
  const out = await preStep()(payload({ step: 2 }), async () => decision([user('x')]))
  assert.equal(out.messages.length, 1)
}

// disabled 不注入
{
  const { ctx, listeners } = makeCtx()
  const { agent, preStep } = makeAgent()
  apply(ctx, makeConfig({ enabled: false }))
  listeners.get('agent/created')({ agent })
  const out = await preStep()(payload(), async () => decision([user('x')]))
  assert.equal(out.messages.length, 1)
}

// 子代理不挂载
{
  const { ctx, listeners } = makeCtx()
  const { agent, preStep } = makeAgent({ origin: 'subagent' })
  apply(ctx, makeConfig())
  listeners.get('agent/created')({ agent })
  assert.equal(preStep(), undefined)
}

// 同一 turn 只注入一次
{
  const { ctx, listeners } = makeCtx()
  const { agent, preStep } = makeAgent()
  apply(ctx, makeConfig())
  listeners.get('agent/created')({ agent })
  const p = payload()
  const next = async () => decision(p.messages)
  const first = await preStep()(p, next)
  const second = await preStep()(p, next)
  assert.equal(first.messages.length, 2)
  assert.equal(second.messages.length, 1, '重复调用不应二次注入')
}

// triggerMode=first 只在第一轮
{
  const { ctx, listeners } = makeCtx()
  const { agent, preStep } = makeAgent()
  apply(ctx, makeConfig({ triggerMode: 'first' }))
  listeners.get('agent/created')({ agent })
  const p2 = payload({ turn: 2 })
  const out = await preStep()(p2, async () => decision(p2.messages))
  assert.equal(out.messages.length, 1)
}

// ask 迟到回答不注入
{
  const { ctx, listeners } = makeCtx()
  const { agent, preStep } = makeAgent()
  apply(ctx, makeConfig())
  listeners.get('agent/created')({ agent })
  const p = payload({ messages: [pendingAnswer()] })
  const out = await preStep()(p, async () => decision(p.messages))
  assert.equal(out.messages.length, 1)
}

// 连续两轮：turn1 注入、turn2 仍注入，且历史注入不阻断
{
  const { ctx, listeners } = makeCtx()
  const { agent, preStep } = makeAgent()
  apply(ctx, makeConfig())
  listeners.get('agent/created')({ agent })
  const u1 = user('第一轮需求')
  const t1 = await preStep()(payload({ messages: [u1], turn: 1 }), async () => decision([u1]))
  assert.equal(t1.messages.length, 2)
  const u2 = user('第二轮：再补充一点')
  const t2 = await preStep()(payload({ messages: [u1, t1.messages[1], u2], turn: 2 }), async () => decision([u1, t1.messages[1], u2]))
  assert.equal(t2.messages.length, 4)
  assert.equal(t2.messages[3].source.kind, 'ask-guide')
}

console.log('ALL TESTS PASSED')
