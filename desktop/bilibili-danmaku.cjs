// Shared decoder for ordinary DanmakuElem fields; unknown protobuf fields are skipped.
const MAX_SEGMENT_BYTES = 2 * 1024 * 1024

function fields(bytes, visit) {
  let offset = 0
  function varint() {
    let value = 0n
    for (let shift = 0n; shift < 70n && offset < bytes.length; shift += 7n) {
      const byte = bytes[offset++]
      value |= BigInt(byte & 127) << shift
      if (!(byte & 128)) return value
    }
    throw new Error('弹幕 protobuf 数据不完整')
  }
  while (offset < bytes.length) {
    const tag = Number(varint())
    const field = Math.floor(tag / 8)
    const wire = tag & 7
    if (!field) throw new Error('弹幕 protobuf 字段无效')
    let value
    if (wire === 0) value = varint()
    else if (wire === 2) {
      const length = Number(varint())
      if (!Number.isSafeInteger(length) || offset + length > bytes.length) throw new Error('弹幕 protobuf 长度无效')
      value = bytes.subarray(offset, offset + length)
      offset += length
    } else if (wire === 1 || wire === 5) {
      offset += wire === 1 ? 8 : 4
      if (offset > bytes.length) throw new Error('弹幕 protobuf 数据不完整')
      continue
    } else throw new Error('弹幕 protobuf 编码不支持')
    visit(field, wire, value)
  }
}

function decodeDanmakuSegment(bytes) {
  if (bytes.length > MAX_SEGMENT_BYTES) throw new Error('弹幕响应过大')
  const comments = []
  let skipped = 0
  let closed = false
  const seen = new Set()
  fields(bytes, (field, wire, value) => {
    if (field === 2 && wire === 0) closed = value === 1n
    if (field !== 1 || wire !== 2) return
    if (comments.length + skipped >= 20000) throw new Error('弹幕条目过多')
    const item = { id: '', time: 0, mode: 1, size: 25, color: 0xffffff, text: '' }
    fields(value, (key, type, data) => {
      if (type === 0) {
        if (key === 1) item.id = data.toString()
        if (key === 2) item.time = Number(data) / 1000
        if (key === 3) item.mode = Number(data)
        if (key === 4) item.size = Number(data)
        if (key === 5) item.color = Number(data) & 0xffffff
      } else if (type === 2 && key === 7) item.text = new TextDecoder().decode(data).slice(0, 500)
      else if (type === 2 && key === 12) item.id = new TextDecoder().decode(data)
    })
    if (![1, 2, 3, 4, 5, 6].includes(item.mode) || !item.text.trim() ||
        !Number.isFinite(item.time) || item.time < 0 || item.time > 7 * 24 * 3600) { skipped++; return }
    item.size = Math.max(12, Math.min(48, item.size))
    const key = item.id || `${item.time}:${item.mode}:${item.text}`
    if (seen.has(key)) return
    seen.add(key)
    comments.push(item)
  })
  comments.sort((a, b) => a.time - b.time)
  return { comments, skipped, closed }
}

function danmakuPath(cid, index, duration) {
  if (!Number.isSafeInteger(cid) || cid <= 0 || !Number.isSafeInteger(index) || index < 1 ||
      !Number.isFinite(duration) || index > Math.ceil(duration / 360)) throw new Error('弹幕分段无效')
  return `/x/v2/dm/web/seg.so?type=1&oid=${cid}&segment_index=${index}`
}

function setupBilibiliDanmaku({ ipcMain, appOrigin, accountForToken, requestBilibiliBytes, getResolvedVideo }) {
  const cache = new Map()
  const origin = new URL(appOrigin)
  ipcMain.handle('bilibili:danmaku', async (event, token, cid, index) => {
    const frame = event.senderFrame
    if (!frame || frame !== event.sender.mainFrame) throw new Error('INVALID_APP_FRAME')
    const url = new URL(frame.url)
    if (url.protocol !== origin.protocol || url.host !== origin.host || url.username || url.password) {
      throw new Error('INVALID_APP_FRAME')
    }
    if (!Number.isSafeInteger(cid) || cid <= 0 || !Number.isSafeInteger(index) || index < 1) {
      throw new Error('BILIBILI_DANMAKU_INVALID_SEGMENT')
    }
    const account = await accountForToken(token)
    const video = getResolvedVideo(account.userId, cid)
    if (!video) throw new Error('BILIBILI_VIDEO_NOT_RESOLVED')
    const pathname = danmakuPath(cid, index, video.duration)
    const key = `${account.userId}:${cid}:${index}`
    for (const [cacheKey, entry] of cache) if (Date.now() >= entry.expiresAt) cache.delete(cacheKey)
    if (!cache.has(key)) {
      const entry = { userId: account.userId, expiresAt: Date.now() + 5 * 60 * 1000 }
      entry.result = requestBilibiliBytes(account.biliSession, `https://api.bilibili.com${pathname}`).then(bytes => {
        if (cache.get(key) !== entry || !getResolvedVideo(account.userId, cid)) {
          throw new Error('BILIBILI_VIDEO_NOT_RESOLVED')
        }
        return { cid, index, ...decodeDanmakuSegment(bytes) }
      }).catch(() => {
        if (cache.get(key) === entry) cache.delete(key)
        throw new Error('BILIBILI_DANMAKU_FAILED')
      })
      cache.set(key, entry)
      if (cache.size > 24) cache.delete(cache.keys().next().value)
    }
    return cache.get(key).result
  })
  return {
    clearUser(userId) {
      for (const [key, entry] of cache) if (entry.userId === userId) cache.delete(key)
    }
  }
}

module.exports = { decodeDanmakuSegment, danmakuPath, setupBilibiliDanmaku }
