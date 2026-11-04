const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { setupBilibiliDanmaku } = require('./bilibili-danmaku.cjs')
const { setupBilibiliLogin } = require('./bilibili-login.cjs')

function fixture() {
  const frame = { url: 'icinema://app/rooms/1' }
  const event = { sender: { mainFrame: frame }, senderFrame: frame }
  let handler, calls = 0
  let fetch = async () => Buffer.alloc(0)
  const service = setupBilibiliDanmaku({
    ipcMain: { handle: (_name, value) => { handler = value } }, appOrigin: 'icinema://app',
    accountForToken: async token => ({ userId: token === 'two' ? 2 : 1, biliSession: { token } }),
    getResolvedVideo: (_userId, cid) => cid === 123 ? { duration: 720 } : null,
    requestBilibiliBytes: (session, url) => {
      calls++
      assert.match(url, /^https:\/\/api\.bilibili\.com\/x\/v2\/dm\/web\/seg\.so\?type=1&oid=123&segment_index=[12]$/)
      assert.ok(session.token)
      return fetch()
    }
  })
  return { service, event, frame, calls: () => calls, setFetch: value => { fetch = value },
    get: (token = 'one', cid = 123, index = 1, caller = event) => handler(caller, token, cid, index) }
}

test('room danmaku only accepts the app main frame and a resolved CID within its duration', async () => {
  const f = fixture()
  for (const caller of [
    { sender: { mainFrame: f.frame }, senderFrame: { url: f.frame.url } },
    (() => { const frame = { url: 'https://example.com/' }; return { sender: { mainFrame: frame }, senderFrame: frame } })()
  ]) await assert.rejects(f.get('one', 123, 1, caller), /INVALID_APP_FRAME/)
  await assert.rejects(f.get('one', 999), /VIDEO_NOT_RESOLVED/)
  await assert.rejects(f.get('one', 123, 3), /弹幕分段无效/)
  await assert.rejects(f.get('one', 'https://127.0.0.1'), /INVALID_SEGMENT/)
  assert.equal(f.calls(), 0)
})

test('segment loads deduplicate per account, cache empty segments, and expire after five minutes', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const f = fixture()
  const result = await Promise.all([f.get(), f.get()])
  assert.deepEqual(result[0], { cid: 123, index: 1, comments: [], skipped: 0, closed: false })
  assert.equal(f.calls(), 1)
  await f.get('two')
  assert.equal(f.calls(), 2)
  f.service.clearUser(1)
  await f.get('two')
  assert.equal(f.calls(), 2)
  await f.get()
  assert.equal(f.calls(), 3)
  t.mock.timers.tick(300001)
  await f.get()
  assert.equal(f.calls(), 4)
})

test('logout invalidates pending data and failed segments remain retryable', async () => {
  const f = fixture()
  let finish
  f.setFetch(() => new Promise(resolve => { finish = resolve }))
  const loading = f.get()
  await new Promise(resolve => setImmediate(resolve))
  const rejected = assert.rejects(loading, /DANMAKU_FAILED/)
  f.service.clearUser(1)
  finish(Buffer.alloc(0))
  await rejected
  f.setFetch(async () => Buffer.from('<html>blocked</html>'))
  await assert.rejects(f.get(), /DANMAKU_FAILED/)
  f.setFetch(async () => Buffer.alloc(0))
  assert.equal((await f.get()).comments.length, 0)
})

test('binary Bilibili requests use the local account session and enforce the response size limit', async () => {
  let oversized = false
  const session = {}
  const { requestBilibiliBytes } = setupBilibiliLogin({
    ipcMain: { handle() {} }, appOrigin: 'icinema://app', apiOrigin: 'https://icinema.site',
    net: { request(options) {
      assert.equal(options.session, session)
      assert.equal(options.useSessionCookies, true)
      assert.equal(options.redirect, 'error')
      const request = new EventEmitter()
      request.setHeader = (name, value) => {
        if (name === 'Accept') assert.equal(value, 'application/octet-stream')
      }
      request.abort = () => request.emit('abort')
      request.end = () => queueMicrotask(() => {
        const response = new EventEmitter()
        response.statusCode = 200
        request.emit('response', response)
        response.emit('data', Buffer.alloc(oversized ? 2 * 1024 * 1024 + 1 : 3))
        response.emit('end')
      })
      return request
    } }
  })
  assert.equal((await requestBilibiliBytes(session, 'https://api.bilibili.com/x/v2/dm/web/seg.so')).length, 3)
  oversized = true
  await assert.rejects(requestBilibiliBytes(session, 'https://api.bilibili.com/x/v2/dm/web/seg.so'), /REQUEST_FAILED/)
})
