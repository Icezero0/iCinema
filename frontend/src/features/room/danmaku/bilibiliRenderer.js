function lowerBound(items, time, after = false) {
  let low = 0, high = items.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (items[middle].time < time || (after && items[middle].time === time)) low = middle + 1
    else high = middle
  }
  return low
}

function densityScore(sourceId, key) {
  const value = `${sourceId}\0${key}`
  let hash = 2166136261
  for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619)
  return (hash >>> 0) % 10000 / 10000
}

class DanmakuTimeline {
  constructor(measure) {
    this.measure = measure
    this.comments = []
    this.sourceId = ''
    this.density = 1
    this.resize(960, 540)
  }
  resize(width, height, scale = 1, area = 0.5) {
    this.width = width
    this.height = height
    this.baseFontSize = Math.max(16, Math.min(30, width * 25 / 1280))
    this.setScale(scale)
    // Stable lane geometry accommodates the largest font setting without moving live comments.
    this.lineHeight = this.baseFontSize * 1.2 * 1.7
    this.rows = Math.max(1, Math.floor((height - 48) / this.lineHeight))
    this.visibleRows = Math.max(1, Math.floor(this.rows * area))
    this.reset()
  }
  reset() { this.active = []; this.cursor = 0; this.lastTime = null }
  setDensity(value) {
    if (Number.isFinite(value)) this.density = Math.max(0, Math.min(1, value))
  }
  setScale(value) {
    if (Number.isFinite(value)) this.scale = Math.max(0.8, Math.min(1.2, value))
    this.fontSize = this.baseFontSize * this.scale
  }
  setComments(comments, sourceId = '') {
    const unique = new Map()
    for (const comment of comments) {
      const key = comment.id || `${comment.time}:${comment.mode}:${comment.text}`
      if (!unique.has(key)) unique.set(key, { ...comment, densityKey: key, score: densityScore(sourceId, key) })
    }
    const previousKeys = new Set(this.comments.map(comment => comment.densityKey))
    const continuing = this.sourceId === sourceId && this.lastTime !== null
    this.sourceId = sourceId
    this.comments = [...unique.values()].sort((a, b) => a.time - b.time)
    if (!continuing) this.reset()
    else {
      // Segment arrivals must not rebuild visible lanes or resample comments already processed.
      const start = lowerBound(this.comments, Math.max(0, this.lastTime - 8))
      this.cursor = lowerBound(this.comments, this.lastTime, true)
      for (let i = start; i < this.cursor; i++) {
        if (!previousKeys.has(this.comments[i].densityKey)) this.add(this.comments[i])
      }
    }
  }
  x(item, time) {
    const distance = item.speed * (time - item.time)
    return item.kind === 'fixed' ? (this.width - item.width) / 2
      : item.kind === 'reverse' ? -item.width + distance : this.width - distance
  }
  add(comment) {
    this.active = this.active.filter(item => item.end > comment.time)
    if (comment.score >= this.density) return
    if (this.active.length >= 120) return
    const kind = comment.mode === 4 || comment.mode === 5 ? 'fixed' : comment.mode === 6 ? 'reverse' : 'scroll'
    const font = this.fontSize * Math.max(0.72, Math.min(1.44, comment.size / 25))
    const width = this.measure(comment.text, font)
    const duration = kind === 'fixed' ? 4 : 8
    const speed = (this.width + width) / duration
    const item = { ...comment, kind, font, width, speed, end: comment.time + duration }
    for (let lane = 0; lane < this.visibleRows; lane++) {
      const row = comment.mode === 4 ? this.rows - 1 - lane : lane
      const fits = this.active.filter(previous => previous.row === row).every(previous => {
        if (kind === 'fixed' || previous.kind !== kind) return false
        const x = this.x(previous, comment.time)
        const gap = kind === 'reverse' ? x - width : this.width - (x + previous.width)
        // A faster/longer comment must not catch the earlier one before it exits.
        return gap >= 12 && (speed <= previous.speed ||
          gap / (speed - previous.speed) >= previous.end - comment.time)
      })
      if (fits) { this.active.push({ ...item, row }); return }
    }
  }
  frame(time) {
    if (!Number.isFinite(time)) return []
    if (this.lastTime === null || time < this.lastTime || time - this.lastTime > 0.75) {
      this.active = []
      this.cursor = lowerBound(this.comments, Math.max(0, time - 8))
    }
    while (this.cursor < this.comments.length && this.comments[this.cursor].time <= time) {
      this.add(this.comments[this.cursor++])
    }
    this.active = this.active.filter(item => item.end > time)
    this.lastTime = time
    return this.active.map(item => ({ ...item, x: this.x(item, time), y: 8 + item.row * this.lineHeight }))
  }
}

class DanmakuOverlay {
  constructor(canvas, video) {
    this.canvas = canvas
    this.video = video
    this.context = canvas.getContext('2d')
    this.enabled = true
    this.opacity = 0.85
    this.scale = 1
    this.area = 0.5
    this.timeline = new DanmakuTimeline((text, size) => {
      this.context.font = this.font(size)
      return this.context.measureText(text).width
    })
    this.observer = new ResizeObserver(() => this.resize())
    this.observer.observe(canvas)
    this.resize()
    const draw = () => { this.draw(); this.animation = requestAnimationFrame(draw) }
    this.animation = requestAnimationFrame(draw)
  }
  font(size) { return `600 ${size}px "Microsoft YaHei", "PingFang SC", sans-serif` }
  resize() {
    const { width, height } = this.canvas.getBoundingClientRect()
    this.ratio = Math.min(2, window.devicePixelRatio || 1)
    this.canvas.width = Math.round(width * this.ratio)
    this.canvas.height = Math.round(height * this.ratio)
    this.timeline.resize(width, height, this.scale, this.area)
  }
  setComments(comments, sourceId) { this.timeline.setComments(comments, sourceId) }
  configure({ enabled = this.enabled, opacity = this.opacity, scale = this.scale, area = this.area,
    density = this.timeline.density }) {
    const enabledChanged = enabled !== this.enabled
    this.enabled = enabled
    this.opacity = opacity
    this.timeline.setDensity(density)
    if (scale !== this.scale) {
      this.scale = scale
      this.timeline.setScale(scale)
    }
    if (area !== this.area) {
      this.area = area; this.resize()
    }
    if (enabledChanged) this.timeline.reset()
  }
  draw() {
    const ctx = this.context
    ctx.setTransform(this.ratio, 0, 0, this.ratio, 0, 0)
    ctx.clearRect(0, 0, this.timeline.width, this.timeline.height)
    if (!this.enabled || this.video.seeking) return
    ctx.globalAlpha = this.opacity
    ctx.textBaseline = 'top'
    ctx.lineJoin = 'round'
    ctx.strokeStyle = 'rgba(0,0,0,.9)'
    ctx.lineWidth = 3
    for (const item of this.timeline.frame(this.video.currentTime)) {
      ctx.font = this.font(item.font)
      ctx.fillStyle = `#${item.color.toString(16).padStart(6, '0')}`
      ctx.strokeText(item.text, item.x, item.y)
      ctx.fillText(item.text, item.x, item.y)
    }
  }
  destroy() { cancelAnimationFrame(this.animation); this.observer.disconnect() }
}
export { DanmakuTimeline, DanmakuOverlay }
