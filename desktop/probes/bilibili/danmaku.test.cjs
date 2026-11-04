const test = require('node:test')
const assert = require('node:assert/strict')
const { decodeDanmakuSegment, danmakuPath } = require('./danmaku.cjs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
let DanmakuTimeline
test.before(async () => {
  ;({ DanmakuTimeline } = await import(pathToFileURL(path.resolve(__dirname,
    '../../../frontend/src/features/room/danmaku/bilibiliRenderer.js')).href))
})

function varint(value) {
  value = BigInt(value)
  const bytes = []
  do { bytes.push(Number(value & 127n) | (value > 127n ? 128 : 0)); value >>= 7n } while (value)
  return Buffer.from(bytes)
}
const number = (key, value) => Buffer.concat([varint(key * 8), varint(value)])
const bytes = (key, value) => Buffer.concat([varint(key * 8 + 2), varint(value.length), value])
function comment({ id = 1n, time = 1000, mode = 1, text = '测试弹幕', color = 0xffffff } = {}) {
  return bytes(1, Buffer.concat([number(1, id), number(2, time), number(3, mode),
    number(4, 25), number(5, color), bytes(7, Buffer.from(text))]))
}

test('segmented protobuf preserves Unicode, timing, colors and IDs above the safe integer limit', () => {
  const result = decodeDanmakuSegment(Buffer.concat([
    comment({ id: 90071992547409931n, time: 3000, text: '<img onerror=alert(1)>信条🎬', color: 0x00aaff }),
    comment({ id: 2, time: 500, mode: 5 }),
    comment({ id: 2, time: 500, mode: 5 }),
    comment({ id: 3, mode: 9 }), number(2, 1), number(100, 42)
  ]))
  assert.equal(result.comments.length, 2)
  assert.equal(result.comments[0].time, 0.5)
  assert.equal(result.comments[1].id, '90071992547409931')
  assert.equal(result.comments[1].color, 0x00aaff)
  assert.equal(result.comments[1].text, '<img onerror=alert(1)>信条🎬')
  assert.equal(result.skipped, 1)
  assert.equal(result.closed, true)
})

test('invalid or oversized protobuf fails instead of being treated as an empty successful response', () => {
  for (const data of [Buffer.from([0]), Buffer.from([0x0a, 100, 1]),
    Buffer.alloc(11, 0x80), Buffer.from('<html>blocked</html>'), Buffer.alloc(2 * 1024 * 1024 + 1)]) {
    assert.throws(() => decodeDanmakuSegment(data))
  }
  assert.deepEqual(decodeDanmakuSegment(Buffer.alloc(0)), { comments: [], skipped: 0, closed: false })
})

test('CID requests only address a valid six-minute segment within the resolved video', () => {
  assert.equal(danmakuPath(42561176767, 5, 1492), '/x/v2/dm/web/seg.so?type=1&oid=42561176767&segment_index=5')
  for (const args of [[1, 0, 360], [1, 2, 360], [-1, 1, 360], [1, 1.5, 360], ['1', 1, 360]]) {
    assert.throws(() => danmakuPath(...args))
  }
})

const item = (time, text = '弹幕', mode = 1) => ({ id: `${time}:${text}`, time, text, mode, size: 25, color: 0xffffff })
function timeline(comments, height = 540) {
  const result = new DanmakuTimeline((text, size) => text.length * size)
  result.resize(960, height)
  result.setComments(comments)
  return result
}
function advance(value, time) {
  // Simulate continuous frames; a large single jump intentionally means a seek.
  while (value.lastTime !== null && time - value.lastTime > 0.5) value.frame(value.lastTime + 0.5)
  return value.frame(time)
}

test('danmaku follows the media clock through pause, seek and different playback rates', () => {
  const value = timeline([item(1), item(10, '第二段')])
  const first = value.frame(2)[0]
  assert.deepEqual(value.frame(2), [first]) // Pausing does not advance wall-clock animation.
  assert.ok(value.frame(3)[0].x < first.x)
  assert.equal(value.frame(11)[0].text, '第二段')
  assert.deepEqual(value.frame(0), [])
  assert.equal(value.frame(2)[0].x, first.x) // Seeking backwards restores the same time/position.
  assert.deepEqual(value.frame(30), [])
})

test('top, bottom and reverse comments have the expected direction, placement and lifetime', () => {
  const value = timeline([item(1, '顶部', 5), item(1, '底部', 4), item(1, '反向', 6)])
  const at2 = value.frame(2)
  assert.equal(at2.length, 3)
  assert.ok(at2.find(x => x.mode === 4).y > at2.find(x => x.mode === 5).y)
  const reverse = at2.find(x => x.mode === 6)
  assert.ok(value.frame(3).find(x => x.mode === 6).x > reverse.x)
  assert.equal(value.frame(6).some(x => x.kind === 'fixed'), false)
  assert.deepEqual(value.frame(10), [])
})

test('crowded lanes drop overlapping comments and a faster long comment cannot catch its predecessor', () => {
  const value = timeline([item(0, '先'), item(0.1, '同时'), item(1, '长'.repeat(30)), item(5, '后')], 90)
  assert.equal(value.frame(1).length, 1)
  assert.equal(value.frame(1)[0].text, '先')
  const at5 = value.frame(5)
  assert.equal(at5.length, 2)
  assert.equal(at5[1].text, '后')
  assert.ok(at5[1].x >= at5[0].x + at5[0].width + 12)
})

test('resizing reflows lanes and segment updates backfill current comments', () => {
  const value = timeline([item(1)])
  const first = value.frame(3)[0]
  value.resize(1280, 720, 1.2, 1)
  const resized = value.frame(3)[0]
  assert.ok(resized.font > first.font)
  value.setComments([item(1), item(1), item(2, '后加载的分段', 5)])
  assert.equal(value.frame(3).length, 2)
})

test('density uses a stable subset for the same CID and ID at each percentage', () => {
  const comments = Array.from({ length: 1000 }, (_, i) => item(i * 10, `弹幕 ${i}`))
  function selected(percent, reverse = false) {
    const value = timeline([])
    value.setDensity(percent / 100)
    value.setComments(reverse ? [...comments].reverse() : comments, 42561176767)
    return comments.filter(comment => value.frame(comment.time + 0.1).some(shown => shown.id === comment.id))
      .map(comment => comment.id)
  }
  const quarter = selected(25)
  const half = selected(50)
  assert.deepEqual(selected(0), [])
  assert.equal(selected(100).length, 1000)
  assert.ok(half.length > 400 && half.length < 600)
  assert.ok(quarter.every(id => half.includes(id)))
  assert.deepEqual(selected(50, true), half)
})

test('changing density only affects new comments and leaves visible comments in their lanes', () => {
  const value = timeline([item(1, '已显示'), item(2, '不显示'), item(4, '重新增加')])
  const first = value.frame(1.25)[0]
  value.setDensity(0)
  assert.deepEqual(value.frame(1.25), [first])
  assert.deepEqual(advance(value, 2.25).map(comment => comment.text), ['已显示'])
  value.setDensity(1)
  assert.deepEqual(value.frame(2.25).map(comment => comment.text), ['已显示'])
  assert.deepEqual(advance(value, 4.25).map(comment => comment.text), ['已显示', '重新增加'])
  assert.deepEqual(value.frame(15), [])
})

test('a new segment cannot remove visible comments or resurrect skipped comments after changing density', () => {
  const first = item(1, '已显示')
  const skipped = item(2, '已跳过')
  const future = item(4, '后续弹幕')
  const value = timeline([])
  value.setComments([first, skipped], 123)
  const visible = value.frame(1.25)[0]
  value.setDensity(0)
  value.setComments([first, skipped, future], 123)
  assert.deepEqual(value.frame(1.25), [visible])
  assert.deepEqual(advance(value, 2.25).map(comment => comment.text), ['已显示'])
  value.setDensity(1)
  value.setComments([first, skipped, future], 123)
  assert.deepEqual(value.frame(2.25).map(comment => comment.text), ['已显示'])
  assert.deepEqual(advance(value, 4.25).map(comment => comment.text), ['已显示', '后续弹幕'])
})

test('seeking and resizing keep density choices stable and a source switch clears old comments', () => {
  const comments = Array.from({ length: 20 }, (_, i) => item(i * 10, `弹幕 ${i}`))
  const value = timeline([])
  value.setDensity(0.5)
  value.setComments(comments, 123)
  for (const comment of comments) {
    const selected = value.frame(comment.time + 0.1).map(entry => entry.id)
    value.frame(0)
    value.resize(1280, 720)
    assert.deepEqual(value.frame(comment.time + 0.1).map(entry => entry.id), selected)
  }
  value.setDensity(1)
  value.setComments([item(1, '旧视频')], 123)
  assert.equal(value.frame(1.1)[0].text, '旧视频')
  value.setComments([item(1, '新视频')], 456)
  assert.deepEqual(value.frame(1.1).map(comment => comment.text), ['新视频'])
})

test('font changes apply only to future comments, including after another segment arrives', () => {
  const comments = [item(1, '原字号'), item(3, '新字号')]
  const value = timeline([])
  value.setComments(comments, 123)
  const original = value.frame(1.1)[0]
  value.setScale(1.2)
  assert.deepEqual(value.frame(1.1), [original])
  value.setComments([...comments, item(5, '下一段')], 123)
  assert.deepEqual(value.frame(1.1), [original])
  const at3 = advance(value, 3.1)
  const old = at3.find(comment => comment.text === '原字号')
  const next = at3.find(comment => comment.text === '新字号')
  assert.equal(old.font, original.font)
  assert.equal(old.width, original.width)
  assert.equal(old.speed, original.speed)
  assert.equal(old.y, original.y)
  assert.ok(next.font > old.font)
})
