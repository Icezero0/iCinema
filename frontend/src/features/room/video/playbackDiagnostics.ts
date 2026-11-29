type Data = Record<string, unknown>;
const events = /^(sample|snapshot|stateTransition|playbackApply|playbackApplied:.*|playbackPlayRejected|video:(waiting|stalled|seeking|seeked|play|playing|pause|canplay|error)|hls:(error|manifestParsed|bufferingPolicy|startupGapAligned|bufferBudgetReduced|bufferFlushing|bufferFlushed))$/;
const labels = ['reason', 'machine', 'from', 'to', 'errorName', 'details', 'implementation', 'videoCodec', 'audioCodec', 'track'] as const;
const eventNumbers = ['previousGoalSeconds', 'forwardBufferGoalSeconds', 'lostSeconds', 'previousBufferEnd', 'currentBufferEnd', 'startOffset', 'endOffset', 'httpStatus'] as const;
const metricLabels = ['playerState', 'mediaHealthState', 'engineKind', 'bufferingMode'] as const;
const numbers = ['readyState', 'networkState', 'currentTime', 'duration', 'bufferAhead', 'videoWidth', 'videoHeight', 'totalVideoFrames', 'droppedVideoFrames'] as const;
const label = (value: unknown) => typeof value === 'string' && /^[\w:.-]{1,160}$/.test(value) ? value : undefined;
const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/** Device-local, opt-in recording; retain only explicitly permitted playback fields. */
export class PlaybackDiagnostics {
  private records: Data[] = [];
  private dropped = 0;
  readonly enabled: boolean;
  private limit: number;
  constructor(enabled: boolean, limit = 400) { this.enabled = enabled; this.limit = limit; }
  accepts(event: string) { return this.enabled && events.test(event); }
  record(event: string, data: Data = {}, metrics: Data = {}) {
    if (!this.accepts(event)) return;
    const row: Data = { at: new Date().toISOString(), event };
    for (const key of labels) row[key] = label(data[key]) ?? number(data[key]);
    for (const key of eventNumbers) row[key] = number(data[key]);
    for (const key of ['fatal', 'toEnd']) if (typeof data[key] === 'boolean') row[key] = data[key];
    for (const key of metricLabels) row[key] = label(metrics[key]);
    for (const key of numbers) row[key] = number(metrics[key]);
    for (const key of ['paused', 'seeking', 'ended']) if (typeof metrics[key] === 'boolean') row[key] = metrics[key];
    if (Array.isArray(metrics.bufferedRanges)) row.ranges = metrics.bufferedRanges.slice(0, 24).map(item => ({ start: number(item?.start), end: number(item?.end) }));
    const readiness = metrics.readyEvaluation as Data | undefined;
    if (readiness && typeof readiness === 'object') row.readiness = {
      reason: label(readiness.reason), ready: readiness.ready === true,
      bufferAhead: number(readiness.bufferAhead), requiredBufferAhead: number(readiness.requiredBufferAhead),
    };
    if (this.records.length >= this.limit) { this.records.shift(); this.dropped++; }
    this.records.push(row);
    return row;
  }
  clear() { this.records = []; this.dropped = 0; }
  exportText(environment: { userAgent: string; language: string; mediaSource: boolean; managedMediaSource: boolean }) {
    return JSON.stringify({ format: 'icinema-playback-diagnostics-v1', generatedAt: new Date().toISOString(),
      environment: { userAgent: environment.userAgent, language: environment.language,
        mediaSource: environment.mediaSource, managedMediaSource: environment.managedMediaSource },
      droppedRecords: this.dropped, records: this.records }, null, 2);
  }
}
