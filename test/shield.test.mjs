import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  ShieldStateStore,
  buildPostCompactionNotice,
  buildPreCompactionNotice,
  extractTurnsFromMessages,
  formatCompactionLogLine,
  formatRecentTurns,
  isAfterReadingLikelyStale,
  isUserDrivenStep,
  localMinuteStamp,
  mergeRecentTurns,
  readAnchorLine,
  readSurfaceHistoryMessages,
  readSurfaceHistoryWithDiag,
  shouldSendPreCompactionRemind,
} from '../lib/core.js'

test('1. 身份锚点只读第 0 行并严格卡死 80 字硬上限，且不修改原文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shield-anchor-'))
  try {
    const f = path.join(dir, 'state-snapshot.md')
    const longLine = '我是姐姐，' + '猫'.repeat(120)
    const content = `\n\n${longLine}\n第二行绝不该出现\n`
    fs.writeFileSync(f, content, 'utf8')
    const anchor = readAnchorLine(f, 80)
    assert.equal([...anchor].length, 80)
    assert.ok(anchor.startsWith('我是姐姐，'))
    assert.ok(!anchor.includes('第二行'))
    assert.equal(fs.readFileSync(f, 'utf8'), content)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('2. 双向原声抽取过滤本插件消息与非用户系统消息，原文一字不改', () => {
  const msgs = [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '晚上吃点水果和零食~' }] },
    { role: 'assistant', content: [{ type: 'text', text: '好，旁边放杯温水。' }] },
    { role: 'user', source: { kind: 'dsh-compaction-shield' }, content: [{ type: 'text', text: '[compaction-shield] 不该混进来' }] },
    { role: 'user', source: { kind: 'plugin', plugin: 'other' }, content: [{ type: 'text', text: '外部提醒不该混进来' }] },
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '明天试新脚本' }] },
    { role: 'assistant', content: [{ type: 'text', text: '行，我记着。' }] },
  ]
  const turns = extractTurnsFromMessages(msgs)
  assert.equal(turns.length, 2)
  assert.equal(turns[0].user, '晚上吃点水果和零食~')
  assert.equal(turns[0].assistant, '好，旁边放杯温水。')
  assert.equal(turns[1].user, '明天试新脚本')
  assert.equal(turns[1].assistant, '行，我记着。')
})

test('3. 压缩后原声硬上限 1200 字：超长时优先保住最新几轮', () => {
  const turns = [
    { user: '旧一' + 'A'.repeat(500), assistant: '答一' + 'B'.repeat(500) },
    { user: '旧二' + 'C'.repeat(400), assistant: '答二' + 'D'.repeat(400) },
    { user: '最新问题：刚聊到哪了？', assistant: '最新回答：正在审护盾插件。' },
  ]
  const text = formatRecentTurns(turns, 4, 1200)
  assert.ok([...text].length <= 1200)
  assert.ok(text.includes('最新问题：刚聊到哪了？'))
  assert.ok(text.includes('最新回答：正在审护盾插件。'))
  assert.ok(!text.includes('旧一'))
})

test('4. 压缩前中性提示与压缩后三段顺序（含第 N 次压缩自知）', () => {
  const pre = buildPreCompactionNotice(0.684)
  assert.equal(pre, '[compaction-shield] 上下文已达 ≈68%，接近压缩线；如有未落盘决定可先记。')

  const post = buildPostCompactionNotice({
    count: 2,
    generation: 2,
    anchorLine: '第 0 行身份锚点',
    recentTurnsText: '[#1]\nta：你好\n我：在呢',
  })
  const i0 = post.indexOf('第 2 次压缩')
  const i1 = post.indexOf('① 身份锚点：第 0 行身份锚点')
  const i2 = post.indexOf('② 压缩前最近双向原声')
  assert.ok(i0 >= 0 && i1 > i0 && i2 > i1)
})

test('5. 极简压缩日志只记时间与水位前后，绝不记聊天内容', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shield-log-'))
  try {
    const store = new ShieldStateStore(dir)
    const fixed = new Date(2026, 10, 28, 14, 3, 0)
    const line = store.appendCompactionLog(0.812, 0.124, fixed)
    assert.equal(line, '2026-11-28 14:03  压缩  pressure 0.81 → 0.12')
    assert.equal(formatCompactionLogLine(null, 0.15, fixed), '2026-11-28 14:03  压缩  pressure ?.?? → 0.15')
    const disk = fs.readFileSync(path.join(dir, 'logs', 'compaction.log'), 'utf8').trim()
    assert.equal(disk, line)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('6. 手动 pin 仅落插件自有 pins/ 目录 + 状态原子持久化', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shield-pin-'))
  try {
    const store = new ShieldStateStore(dir)
    const merged = mergeRecentTurns([], [{ user: '这段很重要', assistant: '收到，立刻留底。' }], 4)
    store.saveSession('s1', { lastGeneration: 1, compactionCount: 1, lastPreRemindDay: '2026-11-28', recentTurns: merged })

    const reloaded = new ShieldStateStore(dir)
    const s1 = reloaded.getSession('s1')
    assert.equal(s1.lastGeneration, 1)
    assert.equal(s1.compactionCount, 1)
    assert.equal(s1.recentTurns.length, 1)

    const pin = reloaded.writeManualPin('s1', s1.recentTurns, '重要架构决策', new Date(2026, 10, 28, 19, 10, 5))
    assert.ok(pin.filePath.startsWith(path.join(dir, 'pins')))
    const txt = fs.readFileSync(pin.filePath, 'utf8')
    assert.ok(txt.includes('重要架构决策'))
    assert.ok(txt.includes('这段很重要'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('7. 静态红线审计：源码与文档零网络请求、零外人宪章、零自传播、零私人路径', () => {
  const pkgRoot = path.resolve(import.meta.dirname, '..')
  for (const rel of ['lib/core.js', 'lib/index.js']) {
    const src = fs.readFileSync(path.join(pkgRoot, rel), 'utf8')
    assert.ok(!/\bfetch\s*\(|node:http|node:https|XMLHttpRequest/.test(src), `${rel} 不得含网络请求`)
    assert.ok(!/dsh plugin\s+--profile/.test(src), `${rel} 不得含自传播安装命令`)
    assert.ok(!/['"`]~\/\.dsh/.test(src), `${rel} 不得写死 ~/.dsh`)
    assert.ok(!/charter|我的心|被我认可的人/.test(src), `${rel} 不得夹带外人宪章`)
  }
  for (const rel of ['lib/core.js', 'lib/index.js', 'README.md', 'CHANGELOG.md', 'package.json', 'cordis.patch.yml']) {
    const txt = fs.readFileSync(path.join(pkgRoot, rel), 'utf8')
    assert.ok(!/D:\\|D:\/LivingRoom|DSH-tools|dsh-home(?![-a-z])/.test(txt), `${rel} 不得残留私人绝对路径`)
  }
})

test('8. SurfaceManager 实机协议：通过 surface.nodes + eventAt(seq) + deriveEventMessage(ev) 读取历史且单事件异常不拖垮', () => {
  const events = new Map([
    [1, { seq: 1, msg: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '第一句' }] } }],
    [2, { seq: 2, broken: true }],
    [3, { seq: 3, msg: { role: 'assistant', content: [{ type: 'text', text: '第一答' }] } }],
  ])
  const mockSession = {
    eventAt: (seq) => events.get(seq),
    surface: {
      nodes: [1, 2, 3],
      deriveEventMessage: (ev) => {
        if (ev.broken) throw new Error('corrupt event')
        return ev.msg
      },
    },
  }
  const msgs = readSurfaceHistoryMessages(mockSession)
  assert.equal(msgs.length, 2)
  assert.equal(msgs[0].content[0].text, '第一句')
  assert.equal(msgs[1].content[0].text, '第一答')
  // 缺少 surface 时必须返回 null，防止调用方误覆盖历史
  assert.equal(readSurfaceHistoryMessages({}), null)
})

test('9. 连续两轮相同用户短语（两个「嗯」）绝不误合并吞掉旧 assistant', () => {
  const first = [{ user: '嗯', assistant: '上一轮的重要回复' }]
  const second = [{ user: '嗯', assistant: '新一轮回复' }]
  const merged = mergeRecentTurns(first, second, 4)
  assert.equal(merged.length, 2)
  assert.equal(merged[0].assistant, '上一轮的重要回复')
  assert.equal(merged[1].assistant, '新一轮回复')
})

test('10. isUserDrivenStep 严格拦截无 source 注入消息与工具循环步', () => {
  assert.equal(isUserDrivenStep({ messages: [{ role: 'user', content: [{ type: 'text', text: '无source内部注入' }] }] }, { kind: 'enter' }), false)
  assert.equal(isUserDrivenStep({ messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '真用户' }] }, { role: 'tool', content: [] }] }, { kind: 'enter' }), false)
  assert.equal(isUserDrivenStep({ messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '真用户' }] }] }, { kind: 'enter', stepCause: 'tool_result' }), false)
  assert.equal(isUserDrivenStep({ messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '真用户' }] }] }, { kind: 'enter' }), true)
})

test('11. defineTool 契约校验：必须声明 output { schema, render }（在有 @deepseek-ai/dsh-tools 环境自动跑真 defineTool）', async () => {
  const indexSrc = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'lib', 'index.js'), 'utf8')
  const toolMatch = indexSrc.match(/defineTool\(\{[\s\S]*?\n      \}\)/)
  assert.ok(toolMatch, '未找到 defineTool 定义')
  assert.ok(/\boutput\s*:\s*\{/.test(toolMatch[0]), 'defineTool 缺少必需的 output 字段')
  assert.ok(/\bschema\s*:\s*\{/.test(toolMatch[0]), 'defineTool.output 缺少 schema')
  assert.ok(/\brender\s*:/.test(toolMatch[0]), 'defineTool.output 缺少 render 函数')

  // 若当前运行环境存在真实 @deepseek-ai/dsh-tools，直接真调 defineTool 不 mock
  try {
    const mod = await import('@deepseek-ai/dsh-tools')
    if (typeof mod?.defineTool === 'function') {
      const def = mod.defineTool({
        name: 'compaction_shield_pin',
        description: 'test',
        parameters: { type: 'object', additionalProperties: false, properties: { note: { type: 'string' } } },
        execute: async () => ({ saved: true, path: 'x', turns: 1, chars: 2 }),
        output: {
          schema: { type: 'object', additionalProperties: true, properties: { saved: { type: 'boolean' } } },
          render: (_a, v) => `ok ${v?.path}`,
        },
      })
      assert.ok(def && typeof def.output?.render === 'function')
    }
  } catch (err) {
    if (err?.code !== 'ERR_MODULE_NOT_FOUND') throw err
  }
})

test('12. surface 零隐私结构诊断 + 兼容 output_text / model / 事件内嵌 assistant message（且严格排除 reasoning）', () => {
  const events = new Map([
    [1, { seq: 1, type: 'user_msg', msg: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '在吗' }] } }],
    [2, { seq: 2, type: 'assistant_msg', msg: { role: 'assistant', content: [{ type: 'reasoning', text: '内部思考绝不该露出来' }, { type: 'output_text', text: '在呢，刚测完护盾。' }] } }],
    [3, { seq: 3, type: 'assistant_raw', message: { role: 'model', content: '补充一句' } }],
  ])
  const mockSession = {
    eventAt: (seq) => events.get(seq),
    surface: {
      nodes: [1, 2, 3],
      deriveEventMessage: (ev) => ev.msg ?? null,
    },
  }
  const { messages, diag } = readSurfaceHistoryWithDiag(mockSession)
  assert.equal(diag.nodes, 3)
  assert.equal(diag.derived, 2)
  assert.equal(diag.fallbackEventMsg, 1)
  assert.equal(diag.roles.user, 1)
  assert.equal(diag.roles.assistant, 1)
  assert.equal(diag.roles.model, 1)
  assert.equal(diag.assistantPartTypes.reasoning, 1)
  assert.equal(diag.assistantPartTypes.output_text, 1)

  const turns = extractTurnsFromMessages(messages)
  assert.equal(turns.length, 1)
  assert.equal(turns[0].user, '在吗')
  assert.ok(turns[0].assistant.includes('在呢，刚测完护盾。'))
  assert.ok(turns[0].assistant.includes('补充一句'))
  assert.ok(!turns[0].assistant.includes('内部思考'))
})

test('13. v0.1.5 压缩日志记录原始 tokens/window，且兼容旧版纯数字签名', () => {
  const fixed = new Date(2026, 10, 30, 7, 30, 0)
  const before = { ratio: 213000 / 309000, pressureTokens: 213000, contextWindow: 309000 }
  const after = { ratio: 80340 / 309000, pressureTokens: 80340, contextWindow: 309000 }
  const line = formatCompactionLogLine(before, after, fixed)
  assert.equal(line, '2026-11-30 07:30  压缩  pressure 0.69 → 0.26  (tokens 213000/309000 → 80340/309000)')
  assert.equal(isAfterReadingLikelyStale(before, after), false)
  assert.equal(isAfterReadingLikelyStale(before, { ...before }), true)
})

test('14. v0.1.5 压缩当轮 projection 滞后时先标 ~ 暂记，下一轮拿到真实读数原地原子补齐', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shield-stale-'))
  try {
    const store = new ShieldStateStore(dir)
    const fixed = new Date(2026, 10, 29, 11, 47, 0)
    const before = { ratio: 213000 / 309000, pressureTokens: 213000, contextWindow: 309000 }
    const staleAfter = { ratio: 213000 / 309000, pressureTokens: 213000, contextWindow: 309000 }

    assert.equal(isAfterReadingLikelyStale(before, staleAfter), true)
    const pendingLine = store.appendCompactionLog(before, staleAfter, fixed, { pending: true, generation: 121 })
    assert.equal(
      pendingLine,
      '2026-11-29 11:47  压缩 (gen 121)  pressure 0.69 → ~0.69  (tokens 213000/309000 → ~213000/309000, 待下轮刷新)'
    )

    // 下一轮拿到真实刷新后的低水位，原地替换为正式记录（保留原 11:47 时间戳与 gen 121 归属）
    const freshAfter = { ratio: 80340 / 309000, pressureTokens: 80340, contextWindow: 309000 }
    const resolved = store.resolvePendingCompactionLog(
      { line: pendingLine, stamp: localMinuteStamp(fixed), before, generation: 121 },
      freshAfter
    )
    assert.equal(
      resolved,
      '2026-11-29 11:47  压缩 (gen 121)  pressure 0.69 → 0.26  (tokens 213000/309000 → 80340/309000, 下轮实测)'
    )
    const diskLines = fs.readFileSync(path.join(dir, 'logs', 'compaction.log'), 'utf8').trim().split(/\r?\n/)
    assert.equal(diskLines.length, 1)
    assert.equal(diskLines[0], resolved)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('15. v0.1.5 下一轮若实测确实未降，诚实标注「下轮实测未降」绝不伪造下降', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shield-nodrop-'))
  try {
    const store = new ShieldStateStore(dir)
    const fixed = new Date(2026, 10, 29, 12, 30, 0)
    const before = { ratio: 213000 / 309000, pressureTokens: 213000, contextWindow: 309000 }
    const pendingLine = store.appendCompactionLog(before, { ...before }, fixed, { pending: true, generation: 122 })
    const resolved = store.resolvePendingCompactionLog(
      { line: pendingLine, stamp: localMinuteStamp(fixed), before, generation: 122 },
      { ...before }
    )
    assert.equal(
      resolved,
      '2026-11-29 12:30  压缩 (gen 122)  pressure 0.69 → 0.69  (tokens 213000/309000 → 213000/309000, 下轮实测未降)'
    )
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('16. v0.1.6 压缩前提醒绑定压缩周期 generation：同周期绝不刷屏，压过一轮进入新周期允许再提醒', () => {
  assert.equal(shouldSendPreCompactionRemind({ lastPreRemindGen: null }, 120), true)
  assert.equal(shouldSendPreCompactionRemind({ lastPreRemindGen: 120 }, 120), false)
  assert.equal(shouldSendPreCompactionRemind({ lastPreRemindGen: 120 }, 121), true)
  assert.equal(shouldSendPreCompactionRemind({ lastPreRemindGen: 121 }, 121), false)
})

test('17. v0.1.6 压缩前提醒文案带 gen N 归属且自定义模板支持 {pct}/{gen} 占位符', () => {
  const def = buildPreCompactionNotice(0.684, '', 121)
  assert.equal(def, '[compaction-shield] 上下文已达 ≈68%（gen 121），接近压缩线；如有未落盘决定可先记。')
  const custom = buildPreCompactionNotice(0.71, '水位 {pct}% · 周期 gen {gen}', 122)
  assert.equal(custom, '水位 71% · 周期 gen 122')
})
