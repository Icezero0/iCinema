import Hls from "hls.js";
import type { BufferedRange, MediaEngineLogger } from "./types";

type Snapshot = { position: number; ranges: BufferedRange[] };
const tracks = ["audio", "video", "audiovideo"] as const;

/** Back off when appending new data removes already-buffered future media. */
export function bindHlsBufferBudget(instance: Hls, video: HTMLVideoElement, options: {
  recoveryBufferSeconds: number;
  epsilonSeconds: number;
  writeLog: MediaEngineLogger;
}) {
  const previous = new Map<string, Snapshot>();
  const flushing = new Set<string>();
  let live = true;

  instance.on(Hls.Events.LEVEL_LOADED, (_event, data) => {
    live = data.details.live;
    if (live) previous.clear();
  });
  instance.on(Hls.Events.BUFFER_FLUSHING, (_event, data) => {
    for (const type of data.type ? [data.type] : tracks) {
      previous.delete(type);
      flushing.add(type);
    }
    options.writeLog("hls:bufferFlushing", {
      track: data.type ?? "all", startOffset: data.startOffset,
      endOffset: data.endOffset, toEnd: !Number.isFinite(data.endOffset),
    });
  });
  instance.on(Hls.Events.BUFFER_FLUSHED, (_event, data) => {
    previous.delete(data.type);
    flushing.delete(data.type);
    options.writeLog("hls:bufferFlushed", { track: data.type });
  });
  instance.on(Hls.Events.BUFFER_APPENDED, (_event, data) => {
    if (live || video.seeking || video.ended || video.error) {
      previous.clear();
      return;
    }
    if (flushing.has(data.type)) return;
    const buffered = data.timeRanges[data.type];
    if (!buffered) return;
    const ranges = Array.from({ length: buffered.length }, (_, index) => ({
      start: buffered.start(index), end: buffered.end(index),
    }));
    const position = video.currentTime;
    const before = previous.get(data.type);
    previous.set(data.type, { position, ranges });
    const fragmentSeconds = data.frag.duration;
    if (!before || !Number.isFinite(fragmentSeconds) || fragmentSeconds <= 0 ||
        position < before.position - options.epsilonSeconds ||
        position - before.position > Math.max(2, fragmentSeconds * 2)) return;

    const containing = (items: BufferedRange[]) => items.find(range =>
      position >= range.start - options.epsilonSeconds && position < range.end);
    const oldRange = containing(before.ranges), newRange = containing(ranges);
    if (!oldRange || !newRange) return;
    const lostSeconds = oldRange.end - newRange.end;
    // Ignore timestamp rounding and ordinary audio/video append boundaries.
    if (lostSeconds < Math.max(1, fragmentSeconds / 2)) return;

    const config = instance.config;
    const oldGoal = Math.min(config.maxBufferLength, config.maxMaxBufferLength);
    const available = newRange.end - position;
    const minimum = Math.max(options.recoveryBufferSeconds * 2, fragmentSeconds * 3);
    if (available <= minimum) return;
    const goal = Math.max(minimum, Math.floor(Math.min(oldGoal * 0.8, available * 0.85)));
    if (goal >= oldGoal) return;

    // Change only this stream's budget. Do not refill up to an unsustainable target.
    config.maxBufferLength = goal;
    config.maxMaxBufferLength = goal;
    previous.clear();
    options.writeLog("hls:bufferBudgetReduced", {
      reason: "forwardBufferLoss", track: data.type, previousGoalSeconds: oldGoal,
      forwardBufferGoalSeconds: goal, lostSeconds,
      previousBufferEnd: oldRange.end, currentBufferEnd: newRange.end,
    });
    // Free distant fragments in both tracks, retaining a continuous playable prefix.
    // Use hls.js's queue so its fragment tracker observes the removals too.
    instance.trigger(Hls.Events.BUFFER_FLUSHING, {
      startOffset: position + goal, endOffset: Number.POSITIVE_INFINITY, type: null,
    });
  });
}
