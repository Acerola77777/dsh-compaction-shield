// index.js —— dsh-compaction-shield Cordis 插件入口（DSH >= 0.2.2-rc.1 < 0.3.0）
// 定位：默认安静的压缩前后双保险护盾。
// 红线：零网络请求 · 零外人宪章 · 零自传播 · 绝不改写用户个人记忆文件 · 跳过子智能体。
import path from 'node:path'
import * as dshSession from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import z from '@deepseek-ai/schemastery'
import {
  ShieldStateStore,
  buildPostCompactionNotice,
  buildPreCompactionNotice,
  extractTurnsFromMessages,
  formatRecentTurns,
  isAfterReadingLikelyStale,
  isUserDrivenStep,
  localDayKey,
  localMinuteStamp,
  normalizePressure,
  readAnchorLine,
  readSurfaceHistoryMessages,
  readSurfaceHistoryWithDiag,
  shouldSendPreCompactionRemind,
} from './core.js'

export const name = 'dsh-compaction-shield'

const DEFAULT_SKIP_PRESETS = ['dsh-superagent:executor', 'dsh-superagent:main']

export const Config = z.object({
  enabled: z.boolean().default(true).description('总开关；关闭后彻底静默不挂载。'),
  preCompactionEnabled: z.boolean().default(true).description('压缩前水位预警开关（独立可关）。'),
  postCompactionEnabled: z.boolean().default(true).description('压缩后第一轮余温锚点开关（独立可关）。'),
  preRatio: z.number().min(0.1).max(0.95).default(0.65)
    .description('压缩前提醒水位（默认 0.65，低于 DSH 默认 0.80 压缩线）。'),
  prePromptTemplate: z.string().default('')
    .description('压缩前提示文案覆盖（留空使用默认极简中性提示；支持 {pct} 与 {gen} 占位符）。'),
  anchorFile: z.string().default('')
    .description('身份锚点文件绝对路径（如 state-snapshot.md），插件严格只读第 0 行。'),
  anchorMaxChars: z.number().step(1).min(20).max(200).default(80)
    .description('身份锚点硬上限字数（默认 80 字）。'),
  recentTurns: z.number().step(1).min(1).max(10).default(4)
    .description('压缩后递回的双向原声轮数（默认 4 轮）。'),
  recentMaxChars: z.number().step(1).min(200).max(4000).default(1200)
    .description('压缩后双向原声硬上限字数（默认 1200 字）。'),
  dataDir: z.string().default('')
    .description('插件自有状态与日志目录；留空走 DSH_HOME/compaction-shield（绝不写死 ~/.dsh）。'),
  enableManualPinTool: z.boolean().default(true)
    .description('是否为主会话注册手动落存原声工具 compaction_shield_pin（仅写入插件自有 pins/ 目录）。'),
  debugDiag: z.boolean().default(false)
    .description('调试开关：开启后在 state.json 写入零隐私的 surface 结构计数（不含任何聊天内容），默认关闭。'),
  skipPresets: z.array(z.string()).default([...DEFAULT_SKIP_PRESETS])
    .description('跳过这些 agent 预设的干活会话，不打扰工具会话。'),
})

export function isSubagent(agent) {
  const h = agent?.session?.header ?? {}
  return h.origin === 'subagent'
    || h.parentSession !== undefined
    || (h.delegationDepth ?? 0) > 0
    || (agent?.options?.subagentDepth ?? 0) > 0
}

function presetOf(agent, projections) {
  try {
    const p = projections?.stateOf?.(agent.session, 'agentPreset')
    if (typeof p === 'string') return p
  } catch { /* ignore */ }
  const h = agent?.session?.header?.agentPreset
  return typeof h === 'string' ? h : undefined
}

// 注意（fork 改名必看）：此处的 source 标识与 core.js 的 isShieldMessage() 成对配合，改名须两处同步修改。
function shieldSource(summary) {
  const version = typeof dshSession.SESSION_FORMAT_VERSION === 'number' ? dshSession.SESSION_FORMAT_VERSION : 0
  if (version >= 3) return { kind: 'dsh-compaction-shield', form: 'notice', summary }
  return { kind: 'plugin', plugin: 'dsh-compaction-shield' }
}

/**
 * 读取当前上下文水位（严格优先使用 DSH 0.2.2+ 的 contextPressure projection）。
 * 绝不调用不存在的 tokenMeter.measure() 造成 TypeError；拿不到数据时返回 null 优雅静默。
 */
export async function readContextPressure(ctx, agent, signal) {
  try {
    const meter = ctx.get('tokenMeter')
    const projections = ctx.get('sessionProjections')

    // 1. TokenMeter 暴露的 contextPressureProjectionHandle.stateOf(session)
    let state = meter?.contextPressureProjectionHandle?.stateOf?.(agent.session)
    // 2. sessionProjections.stateOf(session, 'contextPressure')
    if (!state && projections?.stateOf) {
      state = projections.stateOf(agent.session, 'contextPressure')
    }
    // 3. TokenMeter 同名便捷方法兜底（若存在）
    if (!state && typeof meter?.stateOf === 'function') {
      state = meter.stateOf(agent.session)
    }

    if (state && Number.isFinite(state.pressureTokens) && Number.isFinite(state.contextWindow) && state.contextWindow > 0) {
      return {
        pressureTokens: state.pressureTokens,
        contextWindow: state.contextWindow,
        ratio: state.pressureTokens / state.contextWindow,
      }
    }

    // 4. 旧版兼容最后兜底（仅当 measure 确实是函数时才调用）
    if (typeof meter?.measure === 'function') {
      const llm = ctx.get('llm')
      const cfg = agent.session?.requestHeader?.()?.config
      if (llm && cfg?.provider && cfg?.model) {
        const info = await llm.resolveModelInfo(cfg.provider, cfg.model, signal)
        const cw = info?.context?.contextWindow
        const measured = meter.measure(agent.session)
        if (Number.isFinite(measured?.totalTokens) && Number.isFinite(cw) && cw > 0) {
          return {
            pressureTokens: measured.totalTokens,
            contextWindow: cw,
            ratio: measured.totalTokens / cw,
          }
        }
      }
    }
  } catch {
    return null
  }
  return null
}

function resolveDefaultDataDir(configDir) {
  if (configDir && configDir.trim()) return path.resolve(configDir.trim())
  if (process.env.DSH_HOME && process.env.DSH_HOME.trim()) {
    return path.join(process.env.DSH_HOME.trim(), 'compaction-shield')
  }
  return dshHomePath('compaction-shield')
}

export function apply(ctx, config) {
  if (config.enabled === false) return

  const dataDir = resolveDefaultDataDir(config.dataDir)
  const store = new ShieldStateStore(dataDir)
  const skip = new Set(config.skipPresets ?? DEFAULT_SKIP_PRESETS)
  const agents = ctx.get('agents')
  const mainAgents = new Set()
  const toolFibers = new Map()

  const isMain = (agent) => Boolean(agent) && !isSubagent(agent) && !skip.has(presetOf(agent, ctx.get('sessionProjections')))

  const registerMain = (agent) => {
    if (!isMain(agent)) return
    mainAgents.add(agent)
    if (config.enableManualPinTool === false || toolFibers.has(agent)) return

    try {
      const pinTool = defineTool({
        name: 'compaction_shield_pin',
        description: '手动将当前会话最近几轮双向原声另存一份快照至插件自有 pins/ 目录（绝不修改用户个人日记/账本/快照）。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            note: { type: 'string', description: '可选：一句话备注为什么留这份快照。' },
          },
        },
        execute: async (args, exec) => {
          if (!exec?.agent || isSubagent(exec.agent)) {
            throw new Error('compaction_shield_pin 仅限主会话使用。')
          }
          const sid = String(exec.agent.id || 'default')
          const saved = store.getSession(sid)
          const maxKeep = Math.max(config.recentTurns + 2, 6)
          const surfaceMsgs = readSurfaceHistoryMessages(exec.agent.session)
          const liveTurns = surfaceMsgs ? extractTurnsFromMessages(surfaceMsgs).slice(-maxKeep) : []
          const toPin = liveTurns.length > 0 ? liveTurns : saved.recentTurns
          if (liveTurns.length > 0) store.saveSession(sid, { recentTurns: liveTurns })
          const res = store.writeManualPin(sid, toPin, String(args?.note || '').trim())
          return {
            saved: true,
            path: res.filePath,
            turns: res.turnsCount,
            chars: res.chars,
          }
        },
        // DSH dsh-tools 强制要求声明 output { schema, render }，缺失会在激活阶段直接抛 TypeError
        output: {
          schema: {
            type: 'object',
            additionalProperties: true,
            properties: {
              saved: { type: 'boolean' },
              path: { type: 'string' },
              turns: { type: 'number' },
              chars: { type: 'number' },
            },
          },
          render: (_args, value) =>
            `已存到 ${value?.path ?? '?'}（${value?.turns ?? 0} 轮 / ${value?.chars ?? 0} 字）`,
        },
      })

      const fiber = agent.ctx.inject(['tools'], (c) => {
        c.tools.register(pinTool)
      })
      toolFibers.set(agent, fiber)
    } catch { /* 工具注册异常绝不拖垮核心压缩护盾激活 */ }
  }

  const unregisterMain = (agent) => {
    mainAgents.delete(agent)
    const fiber = toolFibers.get(agent)
    if (fiber) {
      try { fiber.dispose?.() } catch { /* ignore */ }
      toolFibers.delete(agent)
    }
  }

  for (const a of (agents?.list?.() ?? [])) registerMain(a)
  ctx.on('agent/created', ({ agent }) => registerMain(agent))
  ctx.on('agent/disposed', ({ agent }) => unregisterMain(agent))
  ctx.on('agent-preset/selected', (sessionId) => {
    const a = agents?.list?.().find((x) => x.id === sessionId)
    if (!a) return
    if (isMain(a)) registerMain(a)
    else unregisterMain(a)
  })

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    const { agent, signal } = payload ?? {}
    if (!decision || decision.kind !== 'enter' || signal?.aborted) return decision
    if (!mainAgents.has(agent) && !isMain(agent)) return decision

    const sid = String(agent.id || 'default')
    const saved = store.getSession(sid)
    const generation = agent.session?.surface?.replaceGeneration ?? 0
    const pressure = await readContextPressure(ctx, agent, signal)
    const curRatio = pressure ? pressure.ratio : null
    const extra = []

    // A. 检测自动压缩刚刚完成（replaceGeneration 严格递增）
    if (saved.lastGeneration !== null && generation > saved.lastGeneration) {
      const nextCount = (saved.compactionCount || 0) + 1
      const beforePressure = normalizePressure(saved.lastPressure ?? saved.lastPressureRatio)
      const afterPressure = normalizePressure(pressure)
      const stale = isAfterReadingLikelyStale(beforePressure, afterPressure)
      const now = new Date()
      const line = store.appendCompactionLog(beforePressure, afterPressure, now, { pending: stale, generation })
      const nextPending = stale
        ? { line, stamp: localMinuteStamp(now), before: beforePressure, generation }
        : null

      if (config.postCompactionEnabled !== false) {
        const anchorLine = readAnchorLine(config.anchorFile, config.anchorMaxChars)
        const recentTurnsText = formatRecentTurns(saved.recentTurns, config.recentTurns, config.recentMaxChars)
        const noticeText = buildPostCompactionNotice({
          count: nextCount,
          generation,
          anchorLine,
          recentTurnsText,
        })
        extra.push(createUserMessage({
          content: [{ type: 'text', text: noticeText }],
          source: shieldSource(`第 ${nextCount} 次压缩后余温锚点`),
        }))
      }

      // 压缩后立即更新 generation，保证只在紧接着这一轮注入一次，下轮彻底安静
      store.saveSession(sid, {
        lastGeneration: generation,
        compactionCount: nextCount,
        lastPressureRatio: curRatio,
        lastPressure: afterPressure,
        pendingCompactionLog: nextPending,
      })
    } else {
      // A2. 若上一轮压缩后日志因 projection 缓存滞后挂起了待补记项，本轮拿到刷新值后立刻原地补齐
      let nextPending = saved.pendingCompactionLog ?? null
      if (nextPending && pressure !== null) {
        store.resolvePendingCompactionLog(nextPending, pressure)
        nextPending = null
      }

      // B. 未发生压缩：仅从完整 surface.nodes 刷新压缩前原声快照（读不到时保留旧快照，绝不用单步 payload.messages 覆盖历史！）
      const maxKeep = Math.max(config.recentTurns + 2, 6)
      const { messages: surfaceMsgs, diag: surfaceDiag } = readSurfaceHistoryWithDiag(agent.session)
      const surfaceTurns = surfaceMsgs ? extractTurnsFromMessages(surfaceMsgs).slice(-maxKeep) : []
      const nextTurns = surfaceTurns.length > 0 ? surfaceTurns : saved.recentTurns

      let nextRemindDay = saved.lastPreRemindDay
      let nextRemindGen = saved.lastPreRemindGen ?? null

      // C. 压缩前水位预警：仅真人用户发言驱动的新回合 + 按压缩周期（generation）去重（同一周期绝不刷屏，压缩开启新周期后允许再提醒）
      if (
        config.preCompactionEnabled !== false
        && curRatio !== null
        && curRatio >= config.preRatio
        && isUserDrivenStep(payload, decision)
      ) {
        if (shouldSendPreCompactionRemind(saved, generation)) {
          nextRemindGen = generation
          nextRemindDay = localDayKey()
          extra.push(createUserMessage({
            content: [{ type: 'text', text: buildPreCompactionNotice(curRatio, config.prePromptTemplate, generation) }],
            source: shieldSource(`上下文水位提醒 (gen ${generation})`),
          }))
        }
      }

      const sessionPatch = {
        lastGeneration: generation,
        lastPressureRatio: curRatio,
        lastPressure: normalizePressure(pressure),
        pendingCompactionLog: nextPending,
        lastPreRemindDay: nextRemindDay,
        lastPreRemindGen: nextRemindGen,
        recentTurns: nextTurns,
      }
      if (config.debugDiag === true) sessionPatch.lastSurfaceDiag = surfaceDiag
      store.saveSession(sid, sessionPatch)
    }

    if (extra.length === 0) return decision
    return { ...decision, messages: [...(decision.messages ?? []), ...extra] }
  })
}
