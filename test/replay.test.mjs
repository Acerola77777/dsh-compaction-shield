// replay.test.mjs —— 用「真实形状的脱敏结构切片」测 dsh-compaction-shield 的 core.js
//
// 两个 fixture 仅保留事件类型、块类型与顺序、source.kind，所有文本均为占位符，不含任何真实对话内容：
//   fixtures/normalTurn.json      正常轮（窗口内每轮均有正文）
//   fixtures/emptyShellTurn.json  空壳轮（窗口内夹有只有 reasoning、无 text 正文的轮次）
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FIXTURES_DIR = path.join(HERE, 'fixtures')
const CORE_PATH = process.env.SHIELD_CORE ?? path.resolve(HERE, '../lib/core.js')
const core = await import(pathToFileURL(CORE_PATH).href)

function makeSession(events) {
  const bySeq = new Map(events.map((ev) => [ev.seq, ev]))
  const nodes = events.map((ev) => ev.seq).sort((a, b) => a - b)
  return {
    surface: {
      nodes,
      deriveEventMessage(ev) {
        return {
          role: ev.role,
          content: ev.content,
          source: ev.sourceKind ? { kind: ev.sourceKind } : undefined,
          id: `f-${ev.seq}`,
        }
      },
    },
    eventAt(seq) { return bySeq.get(seq) },
  }
}

function loadFixture(name) {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, `${name}.json`), 'utf8'))
}

function turnsOf(name) {
  const session = makeSession(loadFixture(name))
  const msgs = core.readSurfaceHistoryMessages(session)
  assert.ok(Array.isArray(msgs) && msgs.length > 0, `${name}: 应该能读出消息`)
  return core.extractTurnsFromMessages(msgs)
}

test('回放 1. 正常轮：窗口里每一轮都有“我”的正文回复', () => {
  const turns = turnsOf('normalTurn')
  assert.ok(turns.length >= 3, `应拼出至少 3 轮，实际 ${turns.length}`)
  const missing = turns.filter((t) => t.user && !t.assistant)
  assert.equal(missing.length, 0, `不该有空壳轮，却有 ${missing.length} 轮没有正文`)
})

test('回放 2. 空壳轮：能准确识别含“有 ta 的话、无我的正文”的混合形状（且排除 reasoning / tool-call）', () => {
  const turns = turnsOf('emptyShellTurn')
  const empty = turns.filter((t) => t.user && !t.assistant)
  const withText = turns.filter((t) => t.assistant)
  assert.ok(turns.length >= 3, `应拼出至少 3 轮，实际 ${turns.length}`)
  assert.ok(empty.length >= 1, '应该至少有一轮是空壳')
  assert.ok(withText.length >= 1, '空壳之外还应该有带正文的轮次')
})

test('回放 3. 预算硬上限：超长原声不突破 1200 字', () => {
  const long = [{ user: 'x'.repeat(2000), assistant: 'y'.repeat(2000) }]
  const out = core.formatRecentTurns(long, 4, 1200)
  assert.ok([...out].length <= 1200, `输出 ${[...out].length} 字，超过 1200`)
})
