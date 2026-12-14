/**
 * dsh-ask-guide — 宿主半侧：在每条用户消息之后、模型第一步之前，
 * 往本轮请求追加一条 source.kind='ask-guide' 的提示消息，让模型自行判断
 * 是否需要先用 ask_user_question（DSH 自带提问卡片）确认流程。
 *
 * 不自建界面、不调用模型、不改动请求消息以外的任何字段。
 */
import { randomUUID } from 'node:crypto'
import { appendFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { buildInstruction, guideMessage, shouldInject } from './prompt.js'

export const name = 'dsh-ask-guide'

export const Config = z.object({
  enabled: z.boolean().default(true).volatile(),
  triggerMode: z.union([z.const('always'), z.const('first')]).default('always').volatile(),
  timeoutSeconds: z.number().default(7200).volatile(),
  maxQuestions: z.number().default(3).volatile(),
})

function diagPath() {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(home, 'dsh-ask-guide.log')
}

function createDiag() {
  let queue = Promise.resolve()
  return (event, data) => {
    let line
    try {
      line = JSON.stringify({ t: new Date().toISOString(), event, ...(data ?? {}) }) + '\n'
    } catch {
      return
    }
    queue = queue.then(() => appendFile(diagPath(), line, 'utf8')).catch(() => {})
  }
}

export function apply(ctx, config) {
  const diag = createDiag()
  const configSnapshot = () => {
    try {
      return {
        enabled: config.enabled.get(),
        triggerMode: config.triggerMode.get(),
        timeoutSeconds: config.timeoutSeconds.get(),
        maxQuestions: config.maxQuestions.get(),
      }
    } catch (error) {
      return { error: errorText(error) }
    }
  }
  diag('loaded', { config: configSnapshot() })

  const seen = new Map() // agent id -> Set<turn>
  const disposeByAgent = new Map()
  const diagSeen = new WeakSet()
  const log = (level, message) => {
    try {
      const sink = ctx.logger?.[level]
      if (typeof sink === 'function') sink.call(ctx.logger, 'dsh-ask-guide: ' + message)
    } catch {}
    if (level !== 'info') diag('warn', { message })
  }

  const attachAgent = (agent) => {
    if (!agent || disposeByAgent.has(agent)) return
    if (isSubagentSession(agent)) {
      diag('skip-agent', { id: idOf(agent), reason: 'subagent' })
      return
    }
    try {
      const dispose = agent.ctx.on('agent/pre-step', (payload, next) =>
        handlePreStep(ctx, config, seen, agent, payload, next, log, diag, diagSeen),
      )
      disposeByAgent.set(agent, dispose)
      diag('hook-attached', { id: idOf(agent) })
    } catch (error) {
      log('warn', 'hook failed: ' + errorText(error))
    }
  }

  ctx.effect(() => {
    diag('effect', { ok: true })
    const offCreated = ctx.on('agent/created', ({ agent }) => {
      diag('agent-created', { id: idOf(agent), subagent: isSubagentSession(agent) })
      attachAgent(agent)
    })
    const offDisposed = ctx.on('agent/disposed', ({ agent }) => {
      const dispose = disposeByAgent.get(agent)
      if (dispose === undefined) return
      disposeByAgent.delete(agent)
      seen.delete(idOf(agent))
      try {
        dispose()
      } catch {}
    })
    try {
      const agents = ctx.get('agents')
      const list = typeof agents?.list === 'function' ? agents.list() : []
      diag('existing-agents', { count: list.length })
      for (const agent of list) attachAgent(agent)
    } catch (error) {
      diag('existing-agents-error', { message: errorText(error) })
    }

    const late = setTimeout(() => {
      try {
        const agents = ctx.get('agents')
        const list = typeof agents?.list === 'function' ? agents.list() : []
        diag('late-agents', { count: list.length })
        for (const agent of list) attachAgent(agent)
      } catch (error) {
        diag('late-agents-error', { message: errorText(error) })
      }
    }, 3000)

    return () => {
      clearTimeout(late)
      offCreated()
      offDisposed()
      for (const dispose of disposeByAgent.values()) {
        try {
          dispose()
        } catch {}
      }
      disposeByAgent.clear()
      seen.clear()
    }
  }, 'dsh-ask-guide: per-agent hooks')

  try {
    ctx.logger?.info?.('dsh-ask-guide: loaded')
  } catch {}
}

async function handlePreStep(ctx, config, seen, agent, payload, next, log, diag, diagSeen) {
  let forwarded = false
  const sessionId = idOf(agent)
  try {
    if (!diagSeen.has(agent)) {
      diagSeen.add(agent)
      diag('pre-step-first', {
        sessionId,
        turn: payload?.turn,
        step: payload?.step,
        messages: Array.isArray(payload?.messages) ? payload.messages.length : -1,
      })
    }
    if (config.enabled.get() !== true) {
      diag('skip', { sessionId, reason: 'disabled' })
      return next()
    }
    const { messages, turn, step, signal } = payload ?? {}
    if (step !== 1) return next()
    if (signal?.aborted === true) {
      diag('skip', { sessionId, turn, reason: 'aborted' })
      return next()
    }
    if (!isRootAgent(ctx, agent)) {
      diag('skip', { sessionId, turn, reason: 'non-root' })
      return next()
    }
    if (!shouldInject(messages)) {
      diag('skip', { sessionId, turn, reason: 'no-user-text' })
      return next()
    }
    if (config.triggerMode.get() === 'first' && turn !== 1) {
      diag('skip', { sessionId, turn, reason: 'first-only' })
      return next()
    }

    const key = idOf(agent)
    const turns = seen.get(key) ?? new Set()
    if (turns.has(turn)) {
      diag('skip', { sessionId, turn, reason: 'duplicate-turn' })
      return next()
    }
    turns.add(turn)
    seen.set(key, turns)

    const instruction = buildInstruction({
      timeoutSeconds: config.timeoutSeconds.get(),
      maxQuestions: config.maxQuestions.get(),
    })
    const decision = await next()
    forwarded = true
    if (decision === undefined || decision.kind !== 'enter' || !Array.isArray(decision.messages)) {
      diag('skip', { sessionId, turn, reason: 'decision-not-enter', kind: decision?.kind })
      return decision
    }
    diag('inject', { sessionId, turn, messageCount: decision.messages.length })
    // 展开原 decision，保留 startsRequestSeries 等字段。
    return { ...decision, messages: [...decision.messages, guideMessage(instruction, randomUUID())] }
  } catch (error) {
    diag('error', { sessionId, message: errorText(error) })
    log('warn', 'pre-step skipped: ' + errorText(error))
    return forwarded ? undefined : next()
  }
}

function isSubagentSession(agent) {
  try {
    const header = agent?.session?.header
    if (!header) return false
    if (header.origin === 'subagent') return true
    if (header.parentSession !== undefined && header.parentSession !== null) return true
    if (typeof header.parentSessionId === 'string' && header.parentSessionId !== '') return true
  } catch {}
  return false
}

function isRootAgent(ctx, agent) {
  try {
    if (isSubagentSession(agent)) return false
    const live = ctx.get('agents')?.get?.(agent.id)
    if (live !== undefined && live !== agent) return false
  } catch {}
  return true
}

function idOf(agent) {
  try {
    return String(agent?.id ?? agent?.session?.id ?? '?')
  } catch {
    return '?'
  }
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}
