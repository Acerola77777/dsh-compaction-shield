// core.js —— dsh-compaction-shield 纯本地核心逻辑（零网络、零外部依赖、严格只读用户锚点文件）
import fs from 'node:fs'
import path from 'node:path'

const pad = (n) => String(n).padStart(2, '0')

export function localDayKey(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export function localMinuteStamp(d = new Date()) {
  return `${localDayKey(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function localFileStamp(d = new Date()) {
  return `${localDayKey(d)}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

export function clipChars(str, maxChars) {
  const chars = [...String(str ?? '').trim()]
  if (chars.length <= maxChars) return chars.join('')
  return chars.slice(0, Math.max(0, maxChars - 1)).join('') + '…'
}

/**
 * 严格只读身份锚点文件的第 0 行（首个非空行），硬上限 maxChars（默认 80 字）。
 * 绝不写入或修改目标文件。
 */
export function readAnchorLine(anchorFile, maxChars = 80) {
  if (!anchorFile || typeof anchorFile !== 'string') return ''
  try {
    if (!fs.existsSync(anchorFile)) return ''
    const raw = fs.readFileSync(anchorFile, 'utf8')
    const firstNonEmpty = raw.split(/\r?\n/).find((line) => line.trim().length > 0)
    if (!firstNonEmpty) return ''
    return clipChars(firstNonEmpty.trim(), maxChars)
  } catch {
    return ''
  }
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return content.trim()
  if (content && typeof content === 'object' && !Array.isArray(content)) {
    if (typeof content.text === 'string') return content.text.trim()
    return ''
  }
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const part of content) {
    if (typeof part === 'string') {
      const t = part.trim()
      if (t) parts.push(t)
      continue
    }
    if (!part || typeof part !== 'object') continue
    // 只取正文文本块（严格排除 reasoning 思考过程与 tool_call）
    if ((part.type === 'text' || part.type === 'output_text') && typeof part.text === 'string') {
      const t = part.text.trim()
      if (t) parts.push(t)
    }
  }
  return parts.join('\n').trim()
}

// 注意（fork 改名必看）：包名标识在 core.js 的 isShieldMessage() 与 index.js 的 shieldSource() 两处使用，
// 如需改包名请两处同步修改，否则插件自身注入的提示消息会被误当成真人发言混入原声缓存。
function isShieldMessage(msg) {
  const src = msg?.source
  if (!src || typeof src !== 'object') return false
  return src.kind === 'dsh-compaction-shield' || src.plugin === 'dsh-compaction-shield'
}

/**
 * 从会话消息列表中抽取纯净的双向对话轮次（每轮 = { user, assistant }），原文不改写。
 * 自动跳过工具消息、空消息与本插件自身注入的系统提示。
 */
export function extractTurnsFromMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return []
  const turns = []
  let current = null

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object' || isShieldMessage(msg)) continue
    const rawRole = msg.role
    const role = rawRole === 'model' ? 'assistant' : rawRole
    if (role !== 'user' && role !== 'assistant') continue
    // 若存在显式 source 且非用户真人消息（例如别的插件注入的系统提醒），不混入用户原声
    if (role === 'user' && msg.source && msg.source.kind && msg.source.kind !== 'user') continue

    const text = extractTextFromContent(msg.content) || (typeof msg.text === 'string' ? msg.text.trim() : '')
    if (!text) continue

    if (role === 'user') {
      if (current) turns.push(current)
      current = { user: text, assistant: '' }
    } else if (role === 'assistant') {
      if (!current) {
        current = { user: '', assistant: text }
      } else if (!current.assistant) {
        current.assistant = text
      } else {
        current.assistant = `${current.assistant}\n${text}`
      }
    }
  }
  if (current) turns.push(current)
  return turns
}

/**
 * 合并增量轮次（仅用于无法读取完整 surface 历史时的极少数增量场景）：
 * 不做“同 user 文案覆写旧 assistant”的危险合并——只有当上一轮尚未收到 assistant 回复时才补全，
 * 因此连续两句一样的“嗯”/“好”绝不会误合并吞掉上一轮回复。
 */
export function mergeRecentTurns(existing = [], incoming = [], maxKeep = 8) {
  if (!Array.isArray(incoming) || incoming.length === 0) return existing.slice(-maxKeep)
  const out = existing.map((t) => ({ user: t.user || '', assistant: t.assistant || '' }))
  for (const t of incoming) {
    const last = out[out.length - 1]
    if (last && !last.assistant && last.user === (t.user || '') && t.assistant) {
      out[out.length - 1] = { user: last.user, assistant: t.assistant }
    } else {
      out.push({ user: t.user || '', assistant: t.assistant || '' })
    }
  }
  return out.slice(-maxKeep)
}

/**
 * 从 DSH SurfaceManager（surface.nodes + session.eventAt(seq) + surface.deriveEventMessage(ev)）
 * 读取完整可见历史消息，并顺手产出零隐私的结构诊断（仅统计 role/type 数量，绝不记录任何聊天内容）。
 * 读不到时返回 { messages: null, diag }。
 */
export function readSurfaceHistoryWithDiag(session) {
  const surface = session?.surface
  const nodes = surface?.nodes
  const diag = {
    nodes: Array.isArray(nodes) ? nodes.length : 0,
    derived: 0,
    fallbackEventMsg: 0,
    roles: {},
    assistantPartTypes: {},
    nullEventTypes: {},
  }
  if (!Array.isArray(nodes) || nodes.length === 0) return { messages: null, diag }
  if (typeof session?.eventAt !== 'function' || typeof surface?.deriveEventMessage !== 'function') {
    return { messages: null, diag }
  }

  const inc = (obj, k) => { obj[k] = (obj[k] ?? 0) + 1 }
  const out = []
  for (const seq of nodes) {
    let ev
    try {
      ev = session.eventAt(seq)
    } catch {
      continue
    }
    if (!ev) continue
    let msg = null
    try {
      msg = surface.deriveEventMessage(ev)
    } catch {
      msg = null
    }
    if (!msg) {
      const evKind = String(ev.type || ev.kind || ev.eventType || 'unknown')
      inc(diag.nullEventTypes, evKind)
      // 温和兼容：若 deriveEventMessage 返回 null 但事件本身携带有效 assistant message，尝试读取
      const candidate = ev.message && typeof ev.message === 'object' ? ev.message : null
      if (candidate && (candidate.role === 'assistant' || candidate.role === 'model')) {
        msg = candidate
        diag.fallbackEventMsg += 1
      } else {
        continue
      }
    } else {
      diag.derived += 1
    }
    const r = String(msg.role || 'none')
    inc(diag.roles, r)
    if (r === 'assistant' || r === 'model') {
      if (typeof msg.content === 'string') {
        inc(diag.assistantPartTypes, 'string')
      } else if (Array.isArray(msg.content)) {
        for (const p of msg.content) {
          inc(diag.assistantPartTypes, typeof p === 'string' ? 'string' : String(p?.type || 'object'))
        }
      } else {
        inc(diag.assistantPartTypes, msg.content === undefined ? 'undefined' : typeof msg.content)
      }
    }
    out.push(msg)
  }
  return { messages: out.length > 0 ? out : null, diag }
}

export function readSurfaceHistoryMessages(session) {
  return readSurfaceHistoryWithDiag(session).messages
}

/**
 * 严格判断当前 pre-step 是否为真人用户新消息驱动（防止在工具循环中无 source 注入消息误触发提醒）。
 */
export function isUserDrivenStep(payload, decision) {
  // 当前 DSH（0.2.2-rc.5）无 decision.stepCause 字段，此行为前向兼容保留；防打岔实际由下方 role/source 判据生效
  if (decision?.stepCause && /tool/i.test(String(decision.stepCause))) return false
  const msgs = payload?.messages
  if (!Array.isArray(msgs) || msgs.length === 0) return false
  const last = msgs[msgs.length - 1]
  if (last?.role === 'tool') return false
  // 必须至少包含一条显式标注 source.kind === 'user' 的真实用户消息（屏蔽缺失 source 的插件/工具内部注入）
  return msgs.some((m) => m?.role === 'user' && m?.source?.kind === 'user')
}

/**
 * 格式化最后 maxTurns 轮双向原声（我一句、ta 一句），严格守住 maxChars（默认 1200 字）硬上限。
 * 超出时优先保留最新的轮次，从最旧往前裁。
 */
export function formatRecentTurns(turns, maxTurns = 4, maxChars = 1200) {
  if (!Array.isArray(turns) || turns.length === 0 || maxTurns <= 0 || maxChars <= 0) return ''
  const tail = turns.slice(-maxTurns)
  const blocks = tail.map((t, idx) => {
    const lines = []
    if (t.user) lines.push(`ta：${t.user}`)
    if (t.assistant) lines.push(`我：${t.assistant}`)
    return `[#${idx + 1}]\n${lines.join('\n')}`
  }).filter(Boolean)

  // 从最新轮次往前贪心装入预算，保证最后几轮原声绝不丢失
  const kept = []
  let used = 0
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i]
    const sep = kept.length > 0 ? 2 : 0
    const len = [...b].length
    if (used + sep + len <= maxChars) {
      kept.unshift(b)
      used += sep + len
    } else if (kept.length === 0) {
      // 即使单轮超长，也保留该轮末尾最鲜活的 maxChars 字
      const chars = [...b]
      kept.unshift('…' + chars.slice(-(maxChars - 1)).join(''))
      break
    } else {
      break
    }
  }
  return kept.join('\n\n')
}

export function shouldSendPreCompactionRemind(saved, generation) {
  if (!Number.isFinite(generation)) return false
  return saved?.lastPreRemindGen !== generation
}

export function buildPreCompactionNotice(ratio, template = '', generation = null) {
  const pct = Math.round(ratio * 100)
  const hasGen = typeof generation === 'number' && Number.isFinite(generation)
  if (template && typeof template === 'string' && template.trim()) {
    return template
      .replace(/\{pct\}/g, String(pct))
      .replace(/\{gen\}/g, hasGen ? String(generation) : '?')
  }
  const genTag = hasGen ? `（gen ${generation}）` : ''
  return `[compaction-shield] 上下文已达 ≈${pct}%${genTag}，接近压缩线；如有未落盘决定可先记。`
}

/**
 * 压缩后第一轮单次注入文本：严格按顺序与分量拼装，不塞 brief / 日记 / 任何总结。
 */
export function buildPostCompactionNotice({ count, generation, anchorLine, recentTurnsText }) {
  const lines = [
    `[compaction-shield] 本会话刚完成第 ${count} 次压缩（generation ${generation}）。`,
  ]
  if (anchorLine) {
    lines.push(`① 身份锚点：${anchorLine}`)
  }
  if (recentTurnsText) {
    lines.push(`② 压缩前最近双向原声（原话未改写）：\n${recentTurnsText}`)
  }
  return lines.join('\n\n')
}

export function normalizePressure(input) {
  if (input === null || input === undefined) return null
  if (typeof input === 'number') {
    return Number.isFinite(input) ? { ratio: input, pressureTokens: null, contextWindow: null } : null
  }
  if (typeof input === 'object') {
    const tokens = Number.isFinite(input.pressureTokens) ? Math.round(input.pressureTokens) : null
    const win = Number.isFinite(input.contextWindow) && input.contextWindow > 0 ? Math.round(input.contextWindow) : null
    const ratio = Number.isFinite(input.ratio)
      ? input.ratio
      : (tokens !== null && win !== null ? tokens / win : null)
    if (ratio === null && tokens === null) return null
    return { ratio, pressureTokens: tokens, contextWindow: win }
  }
  return null
}

/**
 * 判断压缩刚完成那一轮读到的 after 水位是否疑似 projection 缓存滞后。
 * 若缺少新读数、原始 tokens/window 完全未变、或比率未下降，则返回 true 交由下一轮实测补记。
 */
export function isAfterReadingLikelyStale(beforeInput, afterInput) {
  const before = normalizePressure(beforeInput)
  const after = normalizePressure(afterInput)
  if (!after || after.ratio === null) return true
  if (!before) return false
  if (
    before.pressureTokens !== null && after.pressureTokens !== null
    && before.contextWindow !== null && after.contextWindow !== null
  ) {
    return after.pressureTokens === before.pressureTokens && after.contextWindow === before.contextWindow
  }
  if (before.ratio !== null) {
    return after.ratio >= before.ratio
  }
  return false
}

export function formatCompactionLogLine(beforeInput, afterInput, nowOrStamp = new Date(), opts = {}) {
  const before = normalizePressure(beforeInput)
  const after = normalizePressure(afterInput)
  const fmtRatio = (p) => (p && typeof p.ratio === 'number' && Number.isFinite(p.ratio) ? p.ratio.toFixed(2) : '?.??')
  const stamp = typeof nowOrStamp === 'string' ? nowOrStamp : localMinuteStamp(nowOrStamp)
  const pending = Boolean(opts?.pending)
  const note = typeof opts?.note === 'string' && opts.note.trim() ? opts.note.trim() : ''
  const hasGen = typeof opts?.generation === 'number' && Number.isFinite(opts.generation)
  const genTag = hasGen ? ` (gen ${opts.generation})` : ''
  const afterPrefix = pending ? '~' : ''

  let line = `${stamp}  压缩${genTag}  pressure ${fmtRatio(before)} → ${afterPrefix}${fmtRatio(after)}`

  const hasTokens = (before && before.pressureTokens !== null && before.contextWindow !== null)
    || (after && after.pressureTokens !== null && after.contextWindow !== null)
  if (hasTokens) {
    const fmtTok = (p) => (p && p.pressureTokens !== null && p.contextWindow !== null
      ? `${p.pressureTokens}/${p.contextWindow}`
      : '?/?')
    const suffixParts = [`tokens ${fmtTok(before)} → ${afterPrefix}${fmtTok(after)}`]
    if (pending) suffixParts.push('待下轮刷新')
    else if (note) suffixParts.push(note)
    line += `  (${suffixParts.join(', ')})`
  } else if (pending) {
    line += '  (待下轮刷新)'
  } else if (note) {
    line += `  (${note})`
  }
  return line
}

/**
 * 插件私有状态与日志存储（仅操作插件自己的 dataDir，绝不触碰用户个人记忆文件）。
 */
export class ShieldStateStore {
  constructor(dataDir) {
    this.dataDir = dataDir
    this.statePath = path.join(dataDir, 'state.json')
    this.logPath = path.join(dataDir, 'logs', 'compaction.log')
    this.pinsDir = path.join(dataDir, 'pins')
    this.data = this._load()
  }

  _load() {
    try {
      if (!fs.existsSync(this.statePath)) return { sessions: {} }
      const parsed = JSON.parse(fs.readFileSync(this.statePath, 'utf8'))
      return parsed && typeof parsed === 'object' && parsed.sessions ? parsed : { sessions: {} }
    } catch {
      return { sessions: {} }
    }
  }

  _save() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true })
      const tmp = `${this.statePath}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8')
      fs.renameSync(tmp, this.statePath)
    } catch {
      // 状态落盘失败不阻断主对话
    }
  }

  getSession(sessionId) {
    if (!this.data.sessions[sessionId]) {
      this.data.sessions[sessionId] = {
        lastGeneration: null,
        compactionCount: 0,
        lastPreRemindDay: '',
        lastPreRemindGen: null,
        lastPressureRatio: null,
        lastPressure: null,
        pendingCompactionLog: null,
        recentTurns: [],
      }
    }
    return this.data.sessions[sessionId]
  }

  saveSession(sessionId, patch) {
    const cur = this.getSession(sessionId)
    this.data.sessions[sessionId] = { ...cur, ...patch }
    this._save()
    return this.data.sessions[sessionId]
  }

  appendCompactionLog(beforeInput, afterInput, now = new Date(), opts = {}) {
    try {
      fs.mkdirSync(path.dirname(this.logPath), { recursive: true })
      const line = formatCompactionLogLine(beforeInput, afterInput, now, opts)
      fs.appendFileSync(this.logPath, line + '\n', 'utf8')
      return line
    } catch {
      return ''
    }
  }

  /**
   * 压缩后下一轮拿到刷新后的真实水位时，原地替换上一轮的暂记行（找不到则安全追加），彻底解决 projection 滞后误报。
   */
  resolvePendingCompactionLog(pending, freshAfterInput) {
    if (!pending || typeof pending !== 'object') return ''
    try {
      fs.mkdirSync(path.dirname(this.logPath), { recursive: true })
      const stillSame = isAfterReadingLikelyStale(pending.before, freshAfterInput)
      const note = stillSame ? '下轮实测未降' : '下轮实测'
      const finalLine = formatCompactionLogLine(pending.before, freshAfterInput, pending.stamp || new Date(), {
        pending: false,
        note,
        generation: pending.generation,
      })
      if (fs.existsSync(this.logPath) && pending.line) {
        const raw = fs.readFileSync(this.logPath, 'utf8')
        const lines = raw.split(/\r?\n/)
        const idx = lines.lastIndexOf(pending.line)
        if (idx >= 0) {
          lines[idx] = finalLine
          const tmp = `${this.logPath}.tmp`
          fs.writeFileSync(tmp, lines.join('\n'), 'utf8')
          fs.renameSync(tmp, this.logPath)
          return finalLine
        }
      }
      fs.appendFileSync(this.logPath, finalLine + '\n', 'utf8')
      return finalLine
    } catch {
      return ''
    }
  }

  /**
   * 手动「记一下」快照：只写入插件自己的 pins/ 目录，绝不修改用户的日记/账本/快照。
   */
  writeManualPin(sessionId, turns, note = '', now = new Date()) {
    fs.mkdirSync(this.pinsDir, { recursive: true })
    const fileName = `${localFileStamp(now)}.md`
    const filePath = path.join(this.pinsDir, fileName)
    const body = formatRecentTurns(turns, 6, 3000) || '（当前会话暂无可缓存的双向原声）'
    const md = [
      `# 手动留存原声快照`,
      `- 时间：${localMinuteStamp(now)}`,
      `- 会话：${sessionId}`,
      ...(note ? [`- 备注：${note}`] : []),
      '',
      '## 最近双向原声（原话未改写）',
      '',
      body,
      '',
    ].join('\n')
    fs.writeFileSync(filePath, md, 'utf8')
    return { filePath, chars: [...body].length, turnsCount: turns.length }
  }
}
