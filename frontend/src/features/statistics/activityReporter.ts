export type ActivityState = {
  visible: boolean; activity_age_seconds: number; room_id: number | null; playing: boolean;
  client_type: 'web' | 'desktop'; platform: 'windows' | 'macos' | 'linux' | 'android' | 'ios' | 'other';
  app_version: string | null;
};
export type ActivityPayload = ActivityState & { session_id: string; sequence: number; closed: boolean };
type ActivityResult = { enabled: boolean; accepted: boolean; reset_session: boolean };

export function activitySessionId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 15) | 64; bytes[8] = (bytes[8]! & 63) | 128;
  const text = [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
  return `${text.slice(0,8)}-${text.slice(8,12)}-${text.slice(12,16)}-${text.slice(16,20)}-${text.slice(20)}`;
}

export function videoIsPlaying(video: Pick<HTMLVideoElement, 'paused' | 'ended' | 'seeking' | 'readyState'> | null,
  stalled: boolean, ready: boolean) {
  return Boolean(video && !video.paused && !video.ended && !video.seeking && video.readyState >= 3 && !stalled && ready);
}

/** A failed analytics request must never expire login, toast, or interrupt playback. */
export class ActivityReporter {
  private sessionId: string;
  private sequence = 0;
  private inFlight = false;
  private queued = false;
  private stopped = false;
  private disabled = false;
  private snapshot: () => ActivityState;
  private send: (payload: ActivityPayload) => Promise<ActivityResult>;
  private newId: () => string;

  constructor(snapshot: () => ActivityState,
    send: (payload: ActivityPayload) => Promise<ActivityResult>, newId = activitySessionId) {
    this.snapshot = snapshot; this.send = send; this.newId = newId;
    this.sessionId = newId();
  }

  async pulse(closed = false): Promise<void> {
    if (this.disabled || this.stopped) return;
    if (!closed && this.inFlight) { this.queued = true; return; }
    if (closed) this.stopped = true;
    this.inFlight = true;
    const sessionId = this.sessionId;
    const payload = { ...this.snapshot(), session_id: sessionId, sequence: ++this.sequence, closed };
    try {
      const result = await this.send(payload);
      if (!result.enabled) this.disabled = true;
      if (result.reset_session && !this.stopped && this.sessionId === sessionId) {
        this.sessionId = this.newId(); this.sequence = 0; this.queued = true;
      }
    } catch { /* Best effort; the next heartbeat can resume with no effect on business requests. */ }
    finally {
      this.inFlight = false;
      if (this.queued && !this.stopped && !this.disabled) {
        this.queued = false;
        void this.pulse();
      }
    }
  }
}
