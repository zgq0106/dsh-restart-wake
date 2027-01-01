/**
 * 探针换思路：不造流量，读真实工作痕迹。
 *
 * 模型在工作中每一次工具调用、每一轮 turn 都会派发会话事件（`session/event`），
 * 每一次请求失败由 `agent/request-finish`（0.3.0-rc.4 起）或旧的
 * `agent/request-error` 通知。这些「纸条」比专门建一个 probe 会话更可信：
 *   - 测的是用户真实在用的预设与工具集（probe 会话用的是默认预设）；
 *   - 零额外会话、零额外 token、用户完全无感；
 *   - 有问题时不必等到下一个探针窗口，模型当场就在报错。
 *
 * 本模块只做采集：把最近窗口内的成功/失败落到 `activity.json`。
 * 判定由看门狗（watch.mjs）做，采集本身不判定、不注入、不阻塞主流程。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/** 只保留最近这么多条，文件不会随时间膨胀。 */
export const MAX_RECENT = 50

/** 默认观察窗口：10 分钟。 */
export const DEFAULT_WINDOW_MS = 10 * 60 * 1000

/** 判定为「坏了」的最少连续失败条数。 */
export const DEFAULT_FAILURE_THRESHOLD = 3

export function activityPath(dir) {
  return path.join(dir, 'activity.json')
}

export function emptyActivity(now = Date.now()) {
  return { version: 1, updatedAt: new Date(now).toISOString(), recent: [] }
}

/** 工具结果是失败吗？结构可能变，宁可漏判也不误判。 */
export function toolResultFailed(data) {
  if (!data || typeof data !== 'object') return false
  if (data.ok === false || data.isError === true || data.error === true) return true
  // DSH ≥ 0.3.0-rc.4：失败标志在 ToolResultMessage 上（error 元数据是可选的）。
  if (data.message?.isError === true) return true
  const err = data.error ?? data.errorText ?? data.failure ?? data.errorMessage
  if (typeof err === 'string' && err.trim() !== '') return true
  if (err && typeof err === 'object') return true
  return false
}

/** 从一次事件里提炼「纸条」；不关心的类型返回 null。 */
export function classifyEvent(event, calls) {
  const type = typeof event?.type === 'string' ? event.type : ''
  if (type === 'tool/result') {
    const data = event?.data
    const message = data?.message
    // DSH ≥ 0.3.0-rc.4 的 tool/result 不再带工具名：名字只在同 callId 的 tool/call 里。
    const callId = message?.toolCallId ?? message?.source?.callId ?? data?.callId
    const callName = calls && callId != null ? calls.get(String(callId)) : undefined
    const errorName = data?.error?.name
    const errorCode = data?.error?.code
    return {
      kind: 'tool',
      ok: !toolResultFailed(data),
      text: String(
        data?.name ??
          data?.tool ??
          callName ??
          errorName ??
          errorCode ??
          (message?.isError === true ? 'tool-error' : ''),
      ),
    }
  }
  if (type === 'assistant/message') return { kind: 'turn', ok: true, text: '' }
  if (type === 'turn/end') {
    // 0.2.x 的 reason 是字符串；0.3.0-rc.4 起是 TurnEndReason 对象，看 kind。
    const reason = event?.data?.reason
    const kind = (
      typeof reason === 'string' ? reason : String(reason?.kind ?? '')
    ).toLowerCase()
    const bad = kind === 'error' || kind === 'aborted' || kind === 'failed'
    return { kind: 'turn', ok: !bad, text: kind }
  }
  return null
}

/** 追加一条记录，截断到 MAX_RECENT。返回新对象，不改入参。 */
export function recordActivity(state, entry, { now = Date.now() } = {}) {
  const base = state && Array.isArray(state.recent) ? state : emptyActivity(now)
  const rows = [...base.recent, { ...entry, at: new Date(now).toISOString() }]
  return {
    version: 1,
    updatedAt: new Date(now).toISOString(),
    recent: rows.slice(-MAX_RECENT),
  }
}

/**
 * 纯函数判定：窗口内有没有成功、失败是不是已经成串。
 * @returns {{ verdict: 'alive'|'failing'|'idle', successes: number, failures: number, lastSuccessAt: string, lastErrorAt: string, lastErrorText: string }}
 */
export function summarizeActivity(
  state,
  { now = Date.now(), windowMs = DEFAULT_WINDOW_MS, failureThreshold = DEFAULT_FAILURE_THRESHOLD } = {},
) {
  const rows = (Array.isArray(state?.recent) ? state.recent : []).filter((row) => {
    const at = Date.parse(String(row?.at ?? ''))
    return Number.isFinite(at) && now - at <= windowMs
  })
  const successes = rows.filter((row) => row?.ok === true).length
  const failureRows = rows.filter((row) => row?.ok === false)
  const lastSuccess = [...rows].reverse().find((row) => row?.ok === true)
  const lastError = [...rows].reverse().find((row) => row?.ok === false)

  const common = {
    successes,
    failures: failureRows.length,
    lastSuccessAt: lastSuccess?.at ?? '',
    lastErrorAt: lastError?.at ?? '',
    lastErrorText: String(lastError?.text ?? ''),
  }

  // 窗口内有成功 = 模型确实在用且能用。单次工具报错不代表本体坏了。
  if (successes > 0) return { verdict: 'alive', ...common }
  // 全失败且成串：这才是「纸条在报警」。
  if (failureRows.length >= failureThreshold) return { verdict: 'failing', ...common }
  // 没流量（或零星失败，可能只是参数写错）：不下结论。
  return { verdict: 'idle', ...common }
}

export function readActivity(dir) {
  const file = activityPath(dir)
  try {
    if (!existsSync(file)) return null
    const raw = JSON.parse(String(readFileSync(file, 'utf8')).replace(/^\uFEFF/, ''))
    return raw && typeof raw === 'object' ? raw : null
  } catch {
    return null
  }
}

export function writeActivity(dir, state) {
  try {
    mkdirSync(dir, { recursive: true })
    const file = activityPath(dir)
    const tmp = `${file}.tmp-${process.pid}`
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

/**
 * 挂监听，采集真实事件。返回卸载函数；任何异常都吞掉，采集绝不能影响主流程。
 *
 * @param ctx Cordis 插件上下文
 * @param {{ dir: string }} options 状态目录
 * @param {{ now?: () => number, log?: (msg: string) => void, flushMs?: number }} [deps]
 */
export function startActivityWatch(ctx, options = {}, deps = {}) {
  const dir = options.dir
  if (!dir || typeof ctx?.on !== 'function') return () => {}

  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const log = (message) => {
    try {
      if (typeof deps.log === 'function') deps.log(message)
      else ctx.logger?.info?.(`ownshield: ${message}`)
    } catch {
      /* 日志失败不影响采集 */
    }
  }

  let state = readActivity(dir) ?? emptyActivity(now())
  let dirty = false
  let timer = null

  const flush = () => {
    if (!dirty) return
    dirty = false
    if (!writeActivity(dir, state)) log('activity: 写入失败（下次事件再试）')
  }

  const push = (entry) => {
    state = recordActivity(state, entry, { now: now() })
    dirty = true
    if (timer === null) {
      const flushMs = Number.isFinite(deps.flushMs) ? deps.flushMs : 5000
      timer = setTimeout(() => {
        timer = null
        flush()
      }, flushMs)
      if (typeof timer?.unref === 'function') timer.unref()
    }
  }

  const offCreated = ctx.on('agent/created', ({ agent } = {}) => {
    try {
      if (!agent?.ctx || typeof agent.ctx.on !== 'function') return
      /** 0.4 的 tool/result 不带工具名，用同 callId 的 tool/call 查回来。 */
      const callNames = new Map()
      const offEvent = agent.ctx.on('session/event', (_subject, event) => {
        try {
          if (event?.type === 'tool/call') {
            const callId = event?.data?.callId
            const name = event?.data?.name
            if (callId != null && typeof name === 'string') callNames.set(String(callId), name)
            return
          }
          const entry = classifyEvent(event, callNames)
          if (!entry) return
          if (entry.kind === 'tool') {
            const callId = event?.data?.message?.toolCallId ?? event?.data?.message?.source?.callId
            if (callId != null) callNames.delete(String(callId))
          }
          push(entry)
        } catch {
          /* 采集失败不影响主流程 */
        }
      })
      // DSH ≥ 0.3.0-rc.4：请求结束都派发 agent/request-finish，只把失败结束记成失败纸条。
      const offFinish = agent.ctx.on('agent/request-finish', (payload, next) => {
        try {
          const reason = payload?.reason
          if (reason?.kind === 'error' || reason?.kind === 'aborted') {
            const failure = reason?.failure ?? {}
            push({
              kind: 'request',
              ok: false,
              text: String(failure?.code ?? failure?.message ?? 'request-finish'),
            })
          }
        } catch {
          /* 采集失败不影响主流程 */
        }
        return next()
      })
      // 兼容旧宿主：0.3.0-rc.4 之前只在失败时派发 agent/request-error。
      const offError = agent.ctx.on('agent/request-error', (payload, next) => {
        try {
          const failure = payload?.failure ?? {}
          push({
            kind: 'request',
            ok: false,
            text: String(failure?.code ?? failure?.message ?? 'request-error'),
          })
        } catch {
          /* 同上 */
        }
        return next()
      })
      return () => {
        try {
          offEvent?.()
          offFinish?.()
          offError?.()
        } catch {
          /* 卸载失败忽略 */
        }
      }
    } catch {
      return
    }
  })

  return () => {
    try {
      offCreated?.()
      if (timer !== null) clearTimeout(timer)
      timer = null
      flush()
    } catch {
      /* 卸载失败忽略 */
    }
  }
}
