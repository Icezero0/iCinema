import type { BilibiliDanmakuComment, BilibiliDanmakuSegment } from '@/infra/bilibili-desktop';

export class BilibiliDanmakuSession {
  private target: { cid: number; duration: number } | null = null;
  private generation = 0;
  private enabled = true;
  private time = 0;
  private segments = new Map<number, BilibiliDanmakuSegment>();
  private pending = new Set<number>();
  private retryAt = new Map<number, number>();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private reportedError = false;
  private request: (cid: number, index: number) => Promise<BilibiliDanmakuSegment>;
  private present: (comments: BilibiliDanmakuComment[], cid: number) => void;
  private failed: () => void;

  constructor(
    request: (cid: number, index: number) => Promise<BilibiliDanmakuSegment>,
    present: (comments: BilibiliDanmakuComment[], cid: number) => void,
    failed: () => void,
  ) { this.request = request; this.present = present; this.failed = failed; }

  start(cid: number, duration: number, time = 0) {
    this.stop();
    this.target = { cid, duration };
    this.update(time);
  }
  stop() {
    this.generation++;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.target = null;
    this.segments.clear(); this.pending.clear(); this.retryAt.clear();
    this.reportedError = false;
    this.present([], 0);
  }
  setEnabled(value: boolean) {
    if (this.enabled === value) return;
    this.enabled = value;
    if (!value && this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (value) this.update(this.time);
  }
  private scheduleRetry(delay: number) {
    if (!this.enabled || this.retryTimer) return;
    this.retryTimer = setTimeout(() => { this.retryTimer = null; this.update(this.time); }, delay);
  }
  reload() {
    if (this.target) this.start(this.target.cid, this.target.duration, this.time);
  }
  update(time: number) {
    this.time = Number.isFinite(time) ? Math.max(0, time) : 0;
    if (!this.target || !this.enabled) return;
    const last = Math.ceil(this.target.duration / 360);
    for (const index of new Set([Math.floor(this.time / 360) + 1,
      Math.floor(Math.max(0, this.time - 8) / 360) + 1, Math.floor((this.time + 30) / 360) + 1])) {
      if (index <= last) void this.load(index);
    }
  }
  private async load(index: number) {
    if (!this.target || this.pending.size >= 2 || this.pending.has(index) || this.segments.has(index)) return;
    const remaining = (this.retryAt.get(index) || 0) - Date.now();
    if (remaining > 0) { this.scheduleRetry(remaining); return; }
    const generation = this.generation;
    const cid = this.target.cid;
    this.pending.add(index);
    try {
      const segment = await this.request(cid, index);
      if (generation !== this.generation) return;
      if (segment.cid !== cid || segment.index !== index) throw new Error('BILIBILI_DANMAKU_IDENTITY_MISMATCH');
      this.segments.set(index, segment);
      if (this.segments.size > 6) {
        const current = Math.floor(this.time / 360) + 1;
        const farthest = [...this.segments.keys()].sort((a, b) => Math.abs(b - current) - Math.abs(a - current))[0]!;
        this.segments.delete(farthest);
      }
      this.present([...this.segments.values()].filter(item => !item.closed).flatMap(item => item.comments), cid);
    } catch {
      if (generation !== this.generation) return;
      this.retryAt.set(index, Date.now() + 10000);
      if (!this.reportedError) { this.reportedError = true; this.failed(); }
      this.scheduleRetry(10000);
    } finally {
      if (generation === this.generation) {
        this.pending.delete(index);
        this.update(this.time);
      }
    }
  }
}
