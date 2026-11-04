const {
  BVID_PATTERN,
  candidateUrls,
  pickTracks,
  segmentBase,
  mediaToken,
  benchmarkRanges,
  fastestMediaProbe,
  buildMpd
} = require('./bilibili-media.cjs')

const MEDIA_ORIGIN = 'icinema-bili://app'
const REFERER = 'https://www.bilibili.com/'
const MEDIA_LIFETIME_MS = 2 * 60 * 60 * 1000
const MEDIA_CHUNK_BYTES = 512 * 1024
const MEDIA_ATTEMPT_TIMEOUT_MS = 15000
const MEDIA_SPEED_MARGIN = 1.3
const MEDIA_SPEED_CHECK_MS = 250
const MEDIA_CHUNK_PREFETCH = 2

function setupBilibiliPlayback({ ipcMain, net, protocol, session, appOrigin, accountForToken,
  requestBilibiliJson, fetchBilibiliStatus, bilibiliVideoInfoFromView }) {
  const mediaEntries = new Map()

  function assertAppFrame(event) {
    const frame = event.senderFrame
    if (!frame || frame !== event.sender.mainFrame) throw new Error('INVALID_APP_FRAME')
    const url = new URL(frame.url)
    const expected = new URL(appOrigin)
    if (url.protocol !== expected.protocol || url.host !== expected.host || url.username || url.password) {
      throw new Error('INVALID_APP_FRAME')
    }
  }

  async function sampleMediaRange(url, range, expectedBytes, timeoutMs) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const startedAt = performance.now()
    try {
      const response = await net.fetch(url, {
        method: 'GET',
        headers: { Referer: REFERER, Range: range },
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        signal: controller.signal
      })
      if (response.status !== 206) {
        await response.body?.cancel()
        return 0
      }
      const bytes = (await response.arrayBuffer()).byteLength
      if (bytes !== expectedBytes) return 0
      return bytes * 8 / Math.max(1, performance.now() - startedAt) / 1000
    } catch {
      return 0
    } finally {
      clearTimeout(timer)
    }
  }

  async function probeMediaCandidate(url) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5000)
    let totalBytes
    try {
      const response = await net.fetch(url, {
        method: 'GET',
        headers: { Referer: REFERER, Range: 'bytes=0-1' },
        credentials: 'omit',
        redirect: 'error',
        signal: controller.signal
      })
      const match = /^bytes 0-1\/(\d+)$/i.exec(response.headers.get('content-range') ?? '')
      await response.body?.cancel()
      if (response.status !== 206 || !match) return null
      totalBytes = Number(match[1])
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }

    const probe = { url, totalBytes, sampleMbps: 0 }
    try {
      const [range] = benchmarkRanges(totalBytes)
      const match = /^bytes=(\d+)-(\d+)$/.exec(range)
      const expectedBytes = Number(match[2]) - Number(match[1]) + 1
      probe.sampleMbps = await sampleMediaRange(url, range, expectedBytes, 4000)
    } catch {
      // A valid initial Range response is enough to keep a small media file usable.
    }
    return probe
  }

  async function chooseMediaUrl(track) {
    const candidates = [...new Set(candidateUrls(track))]
    if (!candidates.length) throw new Error('BILIBILI_CDN_UNAVAILABLE')
    const usable = (await Promise.all(candidates.map(probeMediaCandidate))).filter(Boolean)
    const selected = fastestMediaProbe(usable)
    if (!selected) throw new Error('BILIBILI_CDN_UNAVAILABLE')
    const usableCandidates = [selected, ...usable.filter(item =>
      item !== selected && item.totalBytes === selected.totalBytes)
      .sort((a, b) => b.sampleMbps - a.sampleMbps)].map(item => item.url)
    // A probe can fail temporarily; keep every allowed backup for playback retries.
    usableCandidates.push(...candidates.filter(url => !usableCandidates.includes(url)))
    return { ...selected, usableCandidates }
  }

  function clearUser(userId) {
    for (const [token, entry] of mediaEntries) {
      if (entry.userId === userId) mediaEntries.delete(token)
    }
  }

  async function resolve(event, token, bvid, cid) {
    assertAppFrame(event)
    if (typeof bvid !== 'string' || !BVID_PATTERN.test(bvid) ||
        !Number.isSafeInteger(cid) || cid <= 0) throw new Error('BILIBILI_VIDEO_INVALID')
    const account = await accountForToken(token)
    const status = await fetchBilibiliStatus(account.biliSession)
    if (!status.loggedIn) throw new Error('BILIBILI_LOGIN_REQUIRED')
    const viewUrl = new URL('https://api.bilibili.com/x/web-interface/view')
    viewUrl.searchParams.set('bvid', bvid)
    const info = bilibiliVideoInfoFromView(
      await requestBilibiliJson(account.biliSession, viewUrl.href), bvid)
    const part = info.pages.find(item => item.cid === cid)
    if (!part) throw new Error('BILIBILI_PART_UNAVAILABLE')

    const playUrl = new URL('https://api.bilibili.com/x/player/playurl')
    playUrl.searchParams.set('bvid', bvid)
    playUrl.searchParams.set('cid', String(cid))
    playUrl.searchParams.set('qn', '80')
    playUrl.searchParams.set('fnval', '16')
    playUrl.searchParams.set('fourk', '1')
    const response = await requestBilibiliJson(account.biliSession, playUrl.href)
    if (response?.code !== 0 || !response.data?.dash) {
      throw new Error('BILIBILI_DASH_UNAVAILABLE')
    }
    const tracks = pickTracks(response.data.dash, 80)
    const [video, audio] = await Promise.all([
      chooseMediaUrl(tracks.video), chooseMediaUrl(tracks.audio)
    ])
    const duration = part.durationSeconds || Number(response.data.timelength) / 1000
    const tokens = { video: mediaToken(), audio: mediaToken() }
    const mpd = buildMpd(tracks, duration, tokens, MEDIA_ORIGIN)
    const expiresAt = Date.now() + MEDIA_LIFETIME_MS
    for (const [entryToken, entry] of mediaEntries) {
      if (Date.now() >= entry.expiresAt) mediaEntries.delete(entryToken)
    }
    function refreshCandidates(kind, originalTrack) {
      return async () => {
        const updated = await requestBilibiliJson(account.biliSession, playUrl.href)
        if (updated?.code !== 0 || !updated.data?.dash) throw new Error('BILIBILI_DASH_UNAVAILABLE')
        const originalSegment = segmentBase(originalTrack)
        const refreshed = (updated.data.dash[kind] ?? []).find(track => {
          if (Number(track.id) !== Number(originalTrack.id) || track.codecs !== originalTrack.codecs) return false
          try {
            const segment = segmentBase(track)
            return segment.initialization === originalSegment.initialization &&
              segment.indexRange === originalSegment.indexRange
          } catch {
            return false
          }
        })
        if (!refreshed) throw new Error('BILIBILI_TRACK_CHANGED')
        const candidates = [...new Set(candidateUrls(refreshed))]
        if (!candidates.length) throw new Error('BILIBILI_CDN_UNAVAILABLE')
        return candidates
      }
    }
    const bitrateFor = (track, media) => {
      const bitrate = Number(track.bandwidth) || media.totalBytes * 8 / duration
      if (!Number.isFinite(bitrate) || bitrate <= 0) throw new Error('BILIBILI_TRACK_INVALID')
      return bitrate
    }
    mediaEntries.set(tokens.video, { ...video, bitrate: bitrateFor(tracks.video, video),
      kind: 'video', cid, duration, userId: account.userId, expiresAt,
      refresh: refreshCandidates('video', tracks.video), lastRefreshAt: 0, refreshPromise: null })
    mediaEntries.set(tokens.audio, { ...audio, bitrate: bitrateFor(tracks.audio, audio),
      kind: 'audio', userId: account.userId, expiresAt,
      refresh: refreshCandidates('audio', tracks.audio), lastRefreshAt: 0, refreshPromise: null })
    return { bvid, cid, page: part.page, duration, mpd }
  }

  function waitForRetry(delayMs, signal) {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(new Error('MEDIA_REQUEST_CANCELLED'))
      const onAbort = () => {
        clearTimeout(timer)
        reject(new Error('MEDIA_REQUEST_CANCELLED'))
      }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }, delayMs)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  async function refreshMediaCandidates(entry, token) {
    if (Date.now() - entry.lastRefreshAt < 60000) return
    if (!entry.refreshPromise) {
      entry.lastRefreshAt = Date.now()
      entry.refreshPromise = (async () => {
        let timer
        let candidates
        try {
          candidates = await Promise.race([
            entry.refresh(),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error('BILIBILI_REFRESH_TIMEOUT')), 10000)
            })
          ])
        } finally {
          clearTimeout(timer)
        }
        if (mediaEntries.get(token) !== entry) return
        entry.usableCandidates = candidates
        entry.url = candidates[0]
      })().catch(() => {}).finally(() => { entry.refreshPromise = null })
    }
    await entry.refreshPromise
  }

  async function fetchCandidateChunk(entry, candidate, start, end, signal, cache, progress) {
    const expectedBytes = end - start + 1
    const controller = new AbortController()
    let reader
    const onAbort = () => {
      controller.abort()
      // Also settle a pending read when a stream implementation does not propagate fetch cancellation.
      void reader?.cancel().catch(() => {})
    }
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
    const timer = setTimeout(onAbort, MEDIA_ATTEMPT_TIMEOUT_MS)
    try {
      const upstream = await net.fetch(candidate, {
        method: 'GET',
        headers: { Referer: REFERER, Range: `bytes=${start}-${end}` },
        credentials: 'omit',
        cache,
        redirect: 'error',
        signal: controller.signal
      })
      const delivered = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(upstream.headers.get('content-range') ?? '')
      if (upstream.status !== 206 || !delivered || Number(delivered[1]) !== start ||
          Number(delivered[2]) !== end || Number(delivered[3]) !== entry.totalBytes) {
        await upstream.body?.cancel()
        throw new Error('BILIBILI_CDN_INVALID_RANGE')
      }
      if (controller.signal.aborted) throw new Error('MEDIA_REQUEST_CANCELLED')
      if (!upstream.body) throw new Error('BILIBILI_CDN_TRUNCATED')
      reader = upstream.body.getReader()
      const chunk = new Uint8Array(expectedBytes)
      while (true) {
        const { value, done } = await reader.read()
        if (controller.signal.aborted) throw new Error('MEDIA_REQUEST_CANCELLED')
        if (done) break
        if (progress.receivedBytes + value.byteLength > expectedBytes) {
          throw new Error('BILIBILI_CDN_TRUNCATED')
        }
        chunk.set(value, progress.receivedBytes)
        progress.receivedBytes += value.byteLength
      }
      if (progress.receivedBytes !== expectedBytes) throw new Error('BILIBILI_CDN_TRUNCATED')
      return chunk
    } finally {
      if (reader) {
        void reader.cancel().catch(() => {})
        reader.releaseLock()
      }
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }
  }

  function raceMediaCandidates(entry, start, end, signal, cache, playbackRate) {
    const candidates = [...new Set([entry.url, ...entry.usableCandidates])]
    const expectedBytes = end - start + 1
    const requiredBps = entry.bitrate * playbackRate * MEDIA_SPEED_MARGIN
    // Observe half the estimated media duration, bounded to avoid reacting to a single packet
    // or waiting too long for a low-bitrate track. Time waiting for headers counts as well.
    const observationMs = Math.max(500, Math.min(1500,
      expectedBytes * 8 / (entry.bitrate * playbackRate) * 500))
    return new Promise((resolve, reject) => {
      let settled = false
      let next = 0
      const active = new Set()
      let speedTimer = null
      const cleanup = () => {
        clearTimeout(speedTimer)
        signal.removeEventListener('abort', onAbort)
        for (const attempt of active) attempt.controller.abort()
        active.clear()
      }
      const onAbort = () => {
        if (settled) return
        settled = true
        cleanup()
        reject(new Error('MEDIA_REQUEST_CANCELLED'))
      }
      const launch = () => {
        if (settled || active.size >= 2 || next >= candidates.length) return
        const candidate = candidates[next++]
        const attempt = { controller: new AbortController(), startedAt: performance.now(), receivedBytes: 0 }
        active.add(attempt)
        fetchCandidateChunk(entry, candidate, start, end, attempt.controller.signal, cache, attempt).then(chunk => {
          if (settled) return
          settled = true
          entry.url = candidate
          cleanup()
          resolve(chunk)
        }, error => {
          if (!active.delete(attempt) || settled) return
          if (next < candidates.length) launch()
          else if (!active.size) {
            settled = true
            cleanup()
            reject(error)
          }
        })
      }
      const checkSpeed = () => {
        if (settled || next >= candidates.length) return
        const now = performance.now()
        const measured = [...active].map(attempt => {
          const elapsedMs = Math.max(1, now - attempt.startedAt)
          const bps = attempt.receivedBytes * 8 * 1000 / elapsedMs
          return { attempt, elapsedMs, bps,
            remainingMs: bps ? (expectedBytes - attempt.receivedBytes) * 8 * 1000 / bps : Infinity }
        })
        const slow = measured.filter(item => item.elapsedMs >= observationMs &&
          item.attempt.receivedBytes < expectedBytes && item.bps < requiredBps)
        if (slow.length === active.size && slow.length) {
          if (active.size === 2) {
            // Both CDNs are too slow: keep the one closest to completion and try the next
            // candidate in the other slot, rather than waiting for two 15-second timeouts.
            const worst = slow.reduce((a, b) => a.remainingMs > b.remainingMs ? a : b).attempt
            active.delete(worst)
            worst.controller.abort()
          }
          launch()
        }
        if (next < candidates.length) speedTimer = setTimeout(checkSpeed, MEDIA_SPEED_CHECK_MS)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) return onAbort()
      launch()
      if (candidates.length > 1) {
        speedTimer = setTimeout(checkSpeed, observationMs)
      }
    })
  }

  async function fetchMediaChunk(entry, token, start, end, signal, playbackRate) {
    let failedRounds = 0
    while (!signal.aborted && mediaEntries.get(token) === entry && Date.now() < entry.expiresAt) {
      try {
        return await raceMediaCandidates(entry, start, end, signal,
          failedRounds ? 'no-store' : 'default', playbackRate)
      } catch (error) {
        if (signal.aborted) throw new Error('MEDIA_REQUEST_CANCELLED')
        failedRounds++
        await refreshMediaCandidates(entry, token)
        entry.expiresAt = Date.now() + MEDIA_LIFETIME_MS
        await waitForRetry(Math.min(10000, 1000 * 2 ** Math.min(failedRounds - 1, 4)), signal)
      }
    }
    throw new Error('MEDIA_REQUEST_CANCELLED')
  }

  async function mediaResponse(request) {
    const url = new URL(request.url)
    if (url.hostname !== 'app' || url.search || url.hash) return new Response('Not found', { status: 404 })
    const requestOrigin = request.headers.get('origin')
    if (requestOrigin && requestOrigin !== appOrigin) return new Response('Forbidden', { status: 403 })
    const match = /^\/media\/([0-9a-f]{40})$/.exec(url.pathname)
    if (!match) return new Response('Not found', { status: 404 })
    const entry = mediaEntries.get(match[1])
    if (!entry || Date.now() >= entry.expiresAt) {
      mediaEntries.delete(match[1])
      return new Response('Media expired', { status: 410 })
    }
    entry.expiresAt = Date.now() + MEDIA_LIFETIME_MS
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: {
      'Access-Control-Allow-Origin': appOrigin,
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Range, X-ICinema-Playback-Rate'
    } })
    if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 })
    const range = request.headers.get('range')
    if (range && !/^bytes=\d+-\d*$/.test(range)) return new Response('Invalid Range', { status: 416 })
    const totalBytes = entry.totalBytes
    if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0) return new Response('Media unavailable', { status: 502 })
    const requested = range ? /^bytes=(\d+)-(\d*)$/.exec(range) : null
    const start = requested ? Number(requested[1]) : 0
    const end = requested && requested[2] ? Number(requested[2]) : totalBytes - 1
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || end >= totalBytes) {
      return new Response('Invalid Range', { status: 416, headers: { 'Content-Range': `bytes */${totalBytes}` } })
    }
    const requestedRate = Number(request.headers.get('x-icinema-playback-rate'))
    const playbackRate = Number.isFinite(requestedRate) && requestedRate >= 0.25 && requestedRate <= 4
      ? requestedRate : 1
    const lifecycle = new AbortController()
    const onRequestAbort = () => lifecycle.abort()
    request.signal?.addEventListener('abort', onRequestAbort, { once: true })
    if (request.signal?.aborted) lifecycle.abort()
    let nextOffset = start
    const pendingChunks = []
    const cleanup = () => request.signal?.removeEventListener('abort', onRequestAbort)
    function prefetchChunks() {
      while (!lifecycle.signal.aborted && pendingChunks.length < MEDIA_CHUNK_PREFETCH && nextOffset <= end) {
        const chunkStart = nextOffset
        const chunkEnd = Math.min(end, chunkStart + MEDIA_CHUNK_BYTES - 1)
        // Handle rejection immediately, even while an earlier chunk is still being read.
        const result = fetchMediaChunk(entry, match[1], chunkStart, chunkEnd, lifecycle.signal, playbackRate)
          .then(chunk => ({ chunk }), error => ({ error }))
        pendingChunks.push({ end: chunkEnd, result })
        nextOffset = chunkEnd + 1
      }
    }
    const body = new ReadableStream({
      async pull(controller) {
        if (lifecycle.signal.aborted) {
          cleanup()
          controller.error(new Error('MEDIA_REQUEST_CANCELLED'))
          return
        }
        try {
          prefetchChunks()
          const next = pendingChunks[0]
          const result = await next.result
          if (result.error) throw result.error
          if (lifecycle.signal.aborted) throw new Error('MEDIA_REQUEST_CANCELLED')
          pendingChunks.shift()
          controller.enqueue(result.chunk)
          if (next.end === end) {
            cleanup()
            controller.close()
          } else {
            prefetchChunks()
          }
        } catch (error) {
          lifecycle.abort()
          pendingChunks.length = 0
          cleanup()
          controller.error(error)
        }
      },
      cancel() {
        lifecycle.abort()
        pendingChunks.length = 0
        cleanup()
      }
    })
    const responseHeaders = new Headers({
      'Access-Control-Allow-Origin': appOrigin,
      'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
      'Cache-Control': 'private, max-age=300',
      'Content-Type': `${entry.kind}/mp4`,
      'Content-Length': String(end - start + 1),
      'Accept-Ranges': 'bytes'
    })
    if (range) responseHeaders.set('Content-Range', `bytes ${start}-${end}/${totalBytes}`)
    return new Response(body, { status: range ? 206 : 200, headers: responseHeaders })
  }

  ipcMain.handle('bilibili:resolve', resolve)
  session.defaultSession.protocol.handle('icinema-bili', mediaResponse)
  function getResolvedVideo(userId, cid) {
    for (const entry of mediaEntries.values()) {
      if (entry.kind === 'video' && entry.userId === userId && entry.cid === cid && Date.now() < entry.expiresAt) {
        return { duration: entry.duration }
      }
    }
    return null
  }
  return { clearUser, getResolvedVideo }
}

module.exports = { setupBilibiliPlayback }
