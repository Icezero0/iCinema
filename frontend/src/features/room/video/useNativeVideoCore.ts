import { computed, onBeforeUnmount, ref } from "vue";
import { formatTime, readBufferedRanges, readSeekableRanges } from "./mediaUtils";
import type { MediaEngineKind } from "./mediaEngineTypes";
import { ROOM_PLAYER_CONFIG, type RoomPlayerConfig } from "./playerConfig";
import type {
  BufferedRange,
  MediaHealthState,
  PlaybackStateInput,
  PlayerState,
  MediaEngineLogger,
} from "./types";

export function useNativeVideoCore(options: {
  writeLog: MediaEngineLogger;
  config?: RoomPlayerConfig;
}) {
  const config = options.config ?? ROOM_PLAYER_CONFIG;
  const videoRef = ref<HTMLVideoElement | null>(null);
  const sourceUrl = ref("");
  const appliedUrl = ref("");
  const playerState = ref<PlayerState>("idle");
  const mediaHealthState = ref<MediaHealthState>("unknown");
  const errorMessage = ref("");
  const currentTime = ref(0);
  const duration = ref(0);
  const bufferedRanges = ref<BufferedRange[]>([]);
  const seekableRanges = ref<BufferedRange[]>([]);
  const seekRestrictionMessage = ref("");
  const volume = ref(100);
  const activeEngineKind = ref<MediaEngineKind | "none">("none");
  const bufferingMode = ref<"application" | "browser">("application");

  let lastBufferedSignature = "";
  let pendingPlayback: PlaybackStateInput | null = null;
  let readyConfirmTimer: number | null = null;
  let waitingConfirmTimer: number | null = null;
  let playbackApplicationRevision = 0;
  let stallingErrorTimer: number | null = null;
  let stallingLastProgressAtMs = 0;
  let stallingBufferedEndMark = 0;
  let stallingPlaybackTimeMark = 0;
  let bufferedSeekSettleTimer: number | null = null;
  let pendingBufferedSeek = false;
  let stallingRecoveryHandler: (() => boolean) | null = null;
  let stallingTimedOut = false;

  const timelineLabel = computed(() =>
    `${formatTime(currentTime.value)} / ${formatTime(duration.value)}`);

  const progressPercent = computed(() =>
    duration.value > 0
      ? Math.min(100, Math.max(0, (currentTime.value / duration.value) * 100))
      : 0);

  const bufferedProgressPercent = computed(() => {
    const bufferedEnd = bufferedRanges.value.reduce((max, range) => Math.max(max, range.end), 0);
    return duration.value > 0
      ? Math.min(100, Math.max(0, (bufferedEnd / duration.value) * 100))
      : 0;
  });

  const bufferedRangePercents = computed(() =>
    bufferedRanges.value.map((range) => ({
      startPercent: duration.value > 0
        ? Math.min(100, Math.max(0, (range.start / duration.value) * 100))
        : 0,
      endPercent: duration.value > 0
        ? Math.min(100, Math.max(0, (range.end / duration.value) * 100))
        : 0,
    })));

  const bufferAhead = computed(() => {
    const current = currentTime.value;
    const range = findBufferedRangeForCurrentTime(bufferedRanges.value, current);
    return range ? Math.max(0, range.end - current) : 0;
  });

  const canSeek = computed(() => {
    if (!Number.isFinite(duration.value) || duration.value <= 0) return false;
    if (activeEngineKind.value === "hls" || activeEngineKind.value === "local_video" || activeEngineKind.value === "bilibili_dash") {
      return true;
    }

    if (activeEngineKind.value === "direct_video") {
      return seekableRanges.value.length > 0;
    }

    return false;
  });

  function collectMediaMetrics() {
    const video = videoRef.value;
    const ranges = readBufferedRanges(video);
    const current = video?.currentTime ?? currentTime.value;
    const currentRange = findBufferedRangeForCurrentTime(ranges, current);
    const readyEvaluation = evaluateReadyCandidate(video, ranges);

    return {
      playerState: playerState.value,
      mediaHealthState: mediaHealthState.value,
      appliedUrl: appliedUrl.value,
      readyState: video?.readyState ?? null,
      networkState: video?.networkState ?? null,
      paused: video?.paused ?? null,
      ended: video?.ended ?? null,
      seeking: video?.seeking ?? null,
      currentTime: Number(current.toFixed(3)),
      duration: video?.duration && Number.isFinite(video.duration)
        ? Number(video.duration.toFixed(3))
        : null,
      canSeek: canSeek.value,
      seekableRanges: readSeekableRanges(video),
      engineKind: activeEngineKind.value,
      bufferingMode: bufferingMode.value,
      seekRestrictionMessage: seekRestrictionMessage.value,
      bufferAhead: currentRange ? Number((currentRange.end - current).toFixed(3)) : 0,
      bufferedRanges: ranges,
      readyEvaluation,
    };
  }

  function updateMediaMetrics() {
    const video = videoRef.value;
    const ranges = readBufferedRanges(video);
    if (video && !video.seeking && !video.error && video.readyState >= HTMLMediaElement.HAVE_METADATA) {
      // Safari's playhead may advance between getter reads. Compare one captured
      // position, and only seek forward across a real startup gap.
      const previousTime = video.currentTime;
      const alignedTime = normalizeHlsStartTime(previousTime, ranges);
      if (alignedTime - previousTime > config.bufferRangeEpsilonSeconds) {
        prepareSeek(alignedTime, "hlsStartupGap");
        video.currentTime = alignedTime;
        // A tiny initial timestamp gap is not a download/decode failure. Give the seek time to settle.
        if (mediaHealthState.value === "stalling") markStallingProgressNow();
        options.writeLog("hls:startupGapAligned", { from: previousTime, to: alignedTime });
      }
    }
    currentTime.value = video?.currentTime ?? 0;
    duration.value = video?.duration && Number.isFinite(video.duration) ? video.duration : 0;
    bufferedRanges.value = ranges;
    seekableRanges.value = readSeekableRanges(video);
    if (video && Math.abs(video.volume - volume.value / 100) > 0.005) {
      volume.value = Math.round(video.volume * 100);
    }
  }

  function cleanupPlayer() {
    playbackApplicationRevision++;
    pendingPlayback = null;
    clearReadyConfirmation();
    clearWaitingConfirmation();
    clearStallingErrorTimer();
    lastBufferedSignature = "";
    clearBufferedSeekSettle();
    activeEngineKind.value = "none";
    bufferingMode.value = "application";

    const video = videoRef.value;
    if (!video) return;

    video.pause();
    video.removeAttribute("src");
    video.load();
  }

  async function loadSource(
    url: string,
    playback: PlaybackStateInput | null = null,
    engineKind: MediaEngineKind,
    loadOptions: { attachMediaSource?: boolean; bufferingMode?: "application" | "browser" } = {},
  ) {
    cleanupPlayer();
    stallingTimedOut = false;
    updateMediaMetrics();
    errorMessage.value = "";
    appliedUrl.value = url;
    activeEngineKind.value = url ? engineKind : "none";
    bufferingMode.value = loadOptions.bufferingMode ?? "application";
    seekRestrictionMessage.value = "";
    pendingPlayback = playback;

    if (!url) {
      setPlayerState("idle", "sourceCleared");
      setMediaHealthState("unknown", "sourceCleared");
      options.writeLog("sourceCleared", { playback });
      return;
    }

    const video = videoRef.value;
    if (!video) return;

    video.volume = volume.value / 100;
    setPlayerState("loading", "loadSource");
    setMediaHealthStalling("loadSource");
    options.writeLog("applySource", {
      url,
      playback,
      engineKind,
      bufferingMode: bufferingMode.value,
    });

    if (loadOptions.attachMediaSource === false) {
      return;
    }

    video.src = url;
    video.load();
  }

  async function applyPlayback(
    playback: PlaybackStateInput | null,
    optionsForApply: { syncPosition: boolean },
  ) {
    if (!playback) return;
    const applicationRevision = ++playbackApplicationRevision;
    pendingPlayback = null;

    const video = videoRef.value;
    if (!video) {
      pendingPlayback = playback;
      options.writeLog("playbackDeferredNoVideo", { playback, options: optionsForApply });
      return;
    }

    options.writeLog("playbackApply", { playback, options: optionsForApply });

    if (
      optionsForApply.syncPosition &&
      (
        !Number.isFinite(video.duration) ||
        video.duration <= 0
      )
    ) {
      pendingPlayback = playback;
      options.writeLog("playbackDeferredUntilDuration", { playback, options: optionsForApply });
      return;
    }

    if (optionsForApply.syncPosition && playback.position_seconds >= 0) {
      const nextTime = normalizeHlsStartTime(Math.min(
        playback.position_seconds,
        Math.max(0, video.duration - 0.25),
      ));
      if (!canSeekToTime(nextTime)) {
        pendingPlayback = playback;
        seekRestrictionMessage.value = "该视频源暂不支持跳转到目标位置";
        setMediaHealthStalling("applyPlayback:targetNotSeekable");
        return;
      }

      seekRestrictionMessage.value = "";
      prepareSeek(nextTime, "applyPlayback");
      video.currentTime = nextTime;
      updateMediaMetrics();
    }

    video.playbackRate = playback.playback_rate;

    if (playback.status === "playing") {
      try {
        await video.play();
        if (applicationRevision !== playbackApplicationRevision || videoRef.value !== video) return;
        setPlayerState(video.paused ? "paused" : "playing", "applyPlayback:play");
        options.writeLog("playbackApplied:play", { playback });
      } catch (error) {
        if (applicationRevision !== playbackApplicationRevision || videoRef.value !== video) return;
        setPlayerState("paused", "applyPlayback:playRejected");
        options.writeLog("playbackPlayRejected", {
          playback,
          errorName: error instanceof Error ? error.name : null,
          errorMessage: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }

    video.pause();
    setPlayerState("paused", "applyPlayback:pause");
    options.writeLog("playbackApplied:pause", { playback });
  }

  function seekToPercent(value: number) {
    const video = videoRef.value;
    if (!video || duration.value <= 0 || !Number.isFinite(value)) return null;

    const nextTime = normalizeHlsStartTime(duration.value * (Math.min(100, Math.max(0, value)) / 100));
    if (!canSeekToTime(nextTime)) {
      seekRestrictionMessage.value = "该视频源暂不支持跳转到目标位置";
      return null;
    }

    seekRestrictionMessage.value = "";
    prepareSeek(nextTime, "seekToPercent");
    video.currentTime = nextTime;
    currentTime.value = nextTime;
    return nextTime;
  }

  function setVolume(value: number) {
    const normalized = Math.min(100, Math.max(0, Math.round(value)));
    volume.value = normalized;

    if (videoRef.value) {
      videoRef.value.volume = normalized / 100;
    }

    options.writeLog("volumeChanged", { volume: normalized });
  }

  function logProgressIfChanged(event: string) {
    const signature = bufferedRanges.value
      .map((item) => `${item.start}-${item.end}`)
      .join("|");

    if (signature === lastBufferedSignature) return;
    lastBufferedSignature = signature;
    options.writeLog(event);
  }

  function findBufferedRangeForCurrentTime(
    ranges: BufferedRange[],
    time: number,
  ) {
    // Prefer real containment over epsilon matches: near a segment boundary the
    // previous range may still match the tolerance but has no future data left.
    return ranges.find(item => time >= item.start && time < item.end)
      ?? ranges.find(item => time >= item.start - config.bufferRangeEpsilonSeconds && time < item.end)
      ?? ranges.find(item => time >= item.start && time <= item.end + config.bufferRangeEpsilonSeconds);
  }

  function normalizeHlsStartTime(time: number, ranges = readBufferedRanges(videoRef.value)) {
    if (activeEngineKind.value !== "hls") return time;
    const first = ranges[0];
    // MPEG-TS audio/video may begin slightly after zero. Align only this initial gap,
    // never a missing segment further along the timeline or another playback engine.
    if (!first || time < 0 || time >= first.start - config.bufferRangeEpsilonSeconds ||
        first.start <= config.bufferRangeEpsilonSeconds ||
        first.start > config.hlsStartupGapToleranceSeconds) return time;
    return first.start;
  }

  function hasPlayableCurrentBuffer() {
    const video = videoRef.value;
    return Boolean(video && !video.error && !video.seeking &&
      video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA &&
      bufferAhead.value > config.bufferRangeEpsilonSeconds);
  }

  function readStallingBufferedEnd(
    video = videoRef.value,
    ranges = readBufferedRanges(video),
  ) {
    if (!video) return 0;

    const currentRange = findBufferedRangeForCurrentTime(ranges, video.currentTime);
    if (currentRange) return currentRange.end;

    return ranges.reduce((max, range) => Math.max(max, range.end), 0);
  }

  function resetStallingProgressTracking() {
    stallingLastProgressAtMs = 0;
    stallingBufferedEndMark = 0;
    stallingPlaybackTimeMark = 0;
  }

  function markStallingProgressNow() {
    const video = videoRef.value;
    const ranges = readBufferedRanges(video);
    stallingLastProgressAtMs = Date.now();
    stallingBufferedEndMark = readStallingBufferedEnd(video, ranges);
    stallingPlaybackTimeMark = video?.currentTime ?? currentTime.value;
  }

  function refreshStallingProgressTracking() {
    if (mediaHealthState.value !== "stalling") return false;

    const video = videoRef.value;
    const ranges = readBufferedRanges(video);
    const bufferedEnd = readStallingBufferedEnd(video, ranges);
    const playbackTime = video?.currentTime ?? currentTime.value;
    const epsilon = config.stallingProgressEpsilonSeconds;
    const hasBufferedProgress = bufferedEnd > stallingBufferedEndMark + epsilon;
    const hasPlaybackProgress = playbackTime > stallingPlaybackTimeMark + epsilon;

    if (!hasBufferedProgress && !hasPlaybackProgress) return false;

    stallingLastProgressAtMs = Date.now();
    stallingBufferedEndMark = Math.max(stallingBufferedEndMark, bufferedEnd);
    stallingPlaybackTimeMark = Math.max(stallingPlaybackTimeMark, playbackTime);
    return true;
  }

  function noteStallingProgress(reason: string) {
    if (!refreshStallingProgressTracking()) return;

    armStallingErrorTimer(reason);
  }

  function findSeekableRangeForTime(time: number) {
    return seekableRanges.value.find((item) =>
      time >= item.start - config.bufferRangeEpsilonSeconds &&
      time <= item.end + config.bufferRangeEpsilonSeconds);
  }

  function canSeekToTime(time: number) {
    if (!Number.isFinite(duration.value) || duration.value <= 0) return false;

    if (activeEngineKind.value === "hls" || activeEngineKind.value === "local_video" || activeEngineKind.value === "bilibili_dash") {
      return true;
    }

    if (activeEngineKind.value === "direct_video") {
      return Boolean(findSeekableRangeForTime(time));
    }

    return false;
  }

  function evaluateReadyCandidate(
    video = videoRef.value,
    ranges = readBufferedRanges(video),
    targetTime?: number,
  ) {
    if (!video || !appliedUrl.value) {
      return {
        ready: false,
        reason: "no_source",
        bufferAhead: 0,
        requiredBufferAhead: config.readyRecoveryBufferAheadSeconds,
      };
    }

    if (video.error || (mediaHealthState.value === "error" && !stallingTimedOut)) {
      return {
        ready: false,
        reason: "error",
        bufferAhead: 0,
        requiredBufferAhead: config.readyRecoveryBufferAheadSeconds,
      };
    }

    if (video.seeking && targetTime == null) {
      return {
        ready: false,
        reason: "seeking",
        bufferAhead: 0,
        requiredBufferAhead: config.readyRecoveryBufferAheadSeconds,
      };
    }

    const mediaDuration = Number.isFinite(video.duration) ? video.duration : duration.value;
    if (!Number.isFinite(mediaDuration) || mediaDuration <= 0) {
      return {
        ready: false,
        reason: "duration_unavailable",
        bufferAhead: 0,
        requiredBufferAhead: config.readyRecoveryBufferAheadSeconds,
      };
    }

    if (video.ended) {
      return {
        ready: true,
        reason: "ended",
        bufferAhead: 0,
        requiredBufferAhead: 0,
      };
    }

    const current = targetTime ?? video.currentTime;
    const currentRange = findBufferedRangeForCurrentTime(ranges, current);
    if (!currentRange) {
      return {
        ready: false,
        reason: "current_time_not_buffered",
        bufferAhead: 0,
        requiredBufferAhead: config.readyRecoveryBufferAheadSeconds,
      };
    }

    const remaining = Math.max(0, mediaDuration - current);
    const bufferAhead = Math.max(0, currentRange.end - current);
    const reachesEnd =
      currentRange.end >= mediaDuration - config.endOfMediaEpsilonSeconds;
    const requiredBufferAhead = reachesEnd
      ? Math.max(0, remaining - config.endOfMediaEpsilonSeconds)
      : bufferingMode.value === "browser"
        ? config.bufferRangeEpsilonSeconds * 2
        : config.readyRecoveryBufferAheadSeconds;
    const hasEnoughBufferedAhead =
      bufferAhead + config.bufferRangeEpsilonSeconds >= requiredBufferAhead;
    const hasDecodableFuture =
      targetTime != null ||
      video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA ||
      (reachesEnd && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA);

    return {
      ready: hasEnoughBufferedAhead && hasDecodableFuture,
      reason: hasEnoughBufferedAhead
        ? targetTime != null ? "target_buffered" : hasDecodableFuture ? "ready" : "waiting_for_decodable_future"
        : reachesEnd ? "waiting_for_end_buffer" : "waiting_for_buffer_ahead",
      bufferAhead: Number(bufferAhead.toFixed(3)),
      requiredBufferAhead: Number(requiredBufferAhead.toFixed(3)),
      reachesEnd,
      remaining: Number(remaining.toFixed(3)),
      readyState: video.readyState,
    };
  }

  function clearReadyConfirmation() {
    if (readyConfirmTimer == null) return;

    window.clearTimeout(readyConfirmTimer);
    readyConfirmTimer = null;
  }

  function clearWaitingConfirmation() {
    if (waitingConfirmTimer == null) return;
    window.clearTimeout(waitingConfirmTimer);
    waitingConfirmTimer = null;
  }

  function confirmPlaybackWaiting(reason: string) {
    if (mediaHealthState.value !== "ready" || config.waitingConfirmDelayMs <= 0) {
      setMediaHealthStalling(reason);
      return;
    }
    if (waitingConfirmTimer != null) return;
    const waitingVideo = videoRef.value;
    const waitingPosition = waitingVideo?.currentTime ?? 0;
    waitingConfirmTimer = window.setTimeout(() => {
      waitingConfirmTimer = null;
      updateMediaMetrics();
      if (hasPlayableCurrentBuffer() || evaluateReadyCandidate().ready) return;
      if (waitingVideo && waitingVideo === videoRef.value && !waitingVideo.paused &&
          !waitingVideo.seeking && !waitingVideo.error &&
          waitingVideo.currentTime > waitingPosition + config.bufferRangeEpsilonSeconds) {
        // Some browsers keep advancing while emitting waiting/readyState changes.
        // Keep watching until data is ready again or the playhead actually stops.
        confirmPlaybackWaiting(reason);
        return;
      }
      setMediaHealthStalling(`${reason}:confirmed`);
    }, config.waitingConfirmDelayMs);
  }

  function clearStallingErrorTimer() {
    if (stallingErrorTimer == null) return;

    window.clearTimeout(stallingErrorTimer);
    stallingErrorTimer = null;
  }

  function clearBufferedSeekSettle() {
    if (bufferedSeekSettleTimer != null) {
      window.clearTimeout(bufferedSeekSettleTimer);
      bufferedSeekSettleTimer = null;
    }
    pendingBufferedSeek = false;
  }

  function startBufferedSeekSettle(reason: string) {
    if (!appliedUrl.value) return;

    pendingBufferedSeek = true;
    if (bufferedSeekSettleTimer != null) {
      window.clearTimeout(bufferedSeekSettleTimer);
    }

    bufferedSeekSettleTimer = window.setTimeout(() => {
      bufferedSeekSettleTimer = null;
      pendingBufferedSeek = false;
      updateMediaMetrics();

      const evaluation = evaluateReadyCandidate();
      if (evaluation.ready) {
        scheduleReadyConfirmation(`${reason}:bufferedSeekSettled`);
        return;
      }

      setMediaHealthStalling(`${reason}:bufferedSeekSettleExpired`);
    }, config.bufferedSeekSettleMs);
  }

  function armStallingErrorTimer(reason: string) {
    clearStallingErrorTimer();
    if (!appliedUrl.value || config.stallingToErrorMs <= 0) return;

    if (stallingLastProgressAtMs <= 0) {
      markStallingProgressNow();
    }

    const elapsedMs = Date.now() - stallingLastProgressAtMs;
    const timeoutDelayMs = Math.max(0, config.stallingToErrorMs - elapsedMs);

    stallingErrorTimer = window.setTimeout(() => {
      stallingErrorTimer = null;
      if (mediaHealthState.value !== "stalling") return;

      updateMediaMetrics();
      if (refreshStallingProgressTracking()) {
        armStallingErrorTimer(`${reason}:progressObserved`);
        return;
      }

      const silentMs = Date.now() - stallingLastProgressAtMs;
      if (silentMs < config.stallingToErrorMs) {
        armStallingErrorTimer(`${reason}:timeoutDeferred`);
        return;
      }

      if (evaluateReadyCandidate().ready) {
        markStallingProgressNow();
        scheduleReadyConfirmation(`${reason}:bufferStillPlayable`);
        armStallingErrorTimer(`${reason}:bufferStillPlayable`);
        return;
      }

      if (stallingRecoveryHandler) {
        if (stallingRecoveryHandler()) {
          markStallingProgressNow();
          armStallingErrorTimer(`${reason}:retryStreaming`);
          return;
        }
      }

      errorMessage.value = `Media made no progress while stalling for ${Math.round(config.stallingToErrorMs / 1000)}s`;
      stallingTimedOut = true;
      clearReadyConfirmation();
      setMediaHealthState("error", "stallingTimeout", {
        triggerReason: reason,
        timeoutMs: config.stallingToErrorMs,
        silentMs,
        bufferedEnd: Number(stallingBufferedEndMark.toFixed(3)),
        playbackTime: Number(stallingPlaybackTimeMark.toFixed(3)),
      });
    }, timeoutDelayMs);
  }

  function setPlayerState(nextState: PlayerState, reason: string) {
    const previousState = playerState.value;
    if (previousState === nextState) return;

    playerState.value = nextState;
    options.writeLog("stateTransition", {
      machine: "player",
      from: previousState,
      to: nextState,
      reason,
    });
  }

  function setMediaHealthState(
    nextState: MediaHealthState,
    reason: string,
    data: Record<string, unknown> = {},
  ) {
    const previousState = mediaHealthState.value;
    if (previousState === nextState) return;

    mediaHealthState.value = nextState;
    if (nextState !== "ready") clearWaitingConfirmation();
    if (nextState === "stalling") {
      markStallingProgressNow();
      armStallingErrorTimer(reason);
    } else {
      clearStallingErrorTimer();
      resetStallingProgressTracking();
    }
    options.writeLog("stateTransition", {
      machine: "mediaHealth",
      from: previousState,
      to: nextState,
      reason,
      ...data,
    });
  }

  function setMediaHealthStalling(reason: string) {
    clearWaitingConfirmation();
    clearReadyConfirmation();
    setMediaHealthState(appliedUrl.value ? "stalling" : "unknown", reason);
  }

  function prepareSeek(targetTime: number, reason: string) {
    const video = videoRef.value;
    const ranges = readBufferedRanges(video);
    const evaluation = evaluateReadyCandidate(video, ranges, targetTime);
    pendingBufferedSeek = evaluation.ready;

    if (evaluation.ready) {
      clearReadyConfirmation();
      startBufferedSeekSettle(reason);
      return;
    }

    clearBufferedSeekSettle();
    setMediaHealthStalling(`${reason}:targetNotReady`);
  }

  function scheduleReadyConfirmation(reason: string) {
    if (hasPlayableCurrentBuffer()) clearWaitingConfirmation();
    if (!appliedUrl.value || (mediaHealthState.value === "error" && !stallingTimedOut)) return;

    const initialEvaluation = evaluateReadyCandidate();
    if (!initialEvaluation.ready) {
      return;
    }

    if (readyConfirmTimer != null) return;

    readyConfirmTimer = window.setTimeout(() => {
      readyConfirmTimer = null;
      updateMediaMetrics();
      const finalEvaluation = evaluateReadyCandidate();
      if (!finalEvaluation.ready) {
        options.writeLog("readyConfirmationRejected", {
          reason,
          evaluation: finalEvaluation,
        });
        return;
      }

      stallingTimedOut = false;
      errorMessage.value = "";
      setMediaHealthState("ready", `${reason}:readyConfirmationAccepted`, {
        evaluation: finalEvaluation,
      });
      options.writeLog("readyConfirmationAccepted", {
        reason,
        evaluation: finalEvaluation,
      });
    }, config.readyConfirmDelayMs);
  }

  function handleVideoEvent(eventName: string) {
    updateMediaMetrics();

    if (eventName === "loadstart") {
      setPlayerState(appliedUrl.value ? "loading" : "idle", "video:loadstart");
      setMediaHealthStalling("video:loadstart");
    } else if (eventName === "loadedmetadata") {
      if (pendingPlayback && videoRef.value) {
        const playback = pendingPlayback;
        pendingPlayback = null;
        void applyPlayback(playback, { syncPosition: true });
      }
      scheduleReadyConfirmation("loadedmetadata");
    } else if (
      eventName === "loadeddata" ||
      eventName === "canplay" ||
      eventName === "canplaythrough"
    ) {
      setPlayerState(videoRef.value?.paused ? "paused" : "playing", `video:${eventName}`);
      scheduleReadyConfirmation(eventName);
    } else if (eventName === "playing" || eventName === "play") {
      setPlayerState(videoRef.value?.paused ? "paused" : "playing", `video:${eventName}`);
      if (eventName === "playing") {
        scheduleReadyConfirmation(eventName);
      }
    } else if (eventName === "pause") {
      setPlayerState(!appliedUrl.value ? "idle" : videoRef.value?.paused ? "paused" : "playing", "video:pause");
    } else if (eventName === "waiting" || eventName === "stalled") {
      // stalled describes the network request, which may stop while buffered playback is healthy.
      const playableBuffer = evaluateReadyCandidate().ready || hasPlayableCurrentBuffer();
      if (playableBuffer) {
        clearWaitingConfirmation();
        scheduleReadyConfirmation(`video:${eventName}:bufferStillPlayable`);
      } else if (!pendingBufferedSeek) {
        confirmPlaybackWaiting(`video:${eventName}`);
      } else {
        scheduleReadyConfirmation(`video:${eventName}:bufferedSeek`);
      }
      setPlayerState(videoRef.value?.paused ? "paused" : "playing", `video:${eventName}`);
    } else if (eventName === "seeking") {
      if (!pendingBufferedSeek) {
        // HLS gap recovery and browser timestamp adjustments also emit seeking.
        // A seek inside usable buffered data is not a room-wide network stall.
        const video = videoRef.value;
        if (video) prepareSeek(video.currentTime, "video:seeking");
        else setMediaHealthStalling("video:seeking");
      } else {
        scheduleReadyConfirmation("video:seeking:bufferedSeek");
      }
    } else if (eventName === "seeked") {
      scheduleReadyConfirmation(eventName);
    } else if (eventName === "ended") {
      setPlayerState("paused", "video:ended");
      scheduleReadyConfirmation(eventName);
    }

    options.writeLog(`video:${eventName}`);
  }

  function handleVideoError() {
    updateMediaMetrics();
    stallingTimedOut = false;
    clearReadyConfirmation();
    setMediaHealthState("error", "video:error", {
      code: videoRef.value?.error?.code ?? null,
    });
    const video = videoRef.value;
    errorMessage.value = video?.error?.message || `Media error ${video?.error?.code ?? "unknown"}`;
    options.writeLog("video:error", {
      code: video?.error?.code ?? null,
      message: video?.error?.message ?? null,
    });
  }

  function handleTimeUpdate() {
    updateMediaMetrics();
    noteStallingProgress("timeupdate");
    tryApplyPendingSeekablePlayback();
    scheduleReadyConfirmation("timeupdate");
  }

  function handleProgress() {
    updateMediaMetrics();
    noteStallingProgress("video:progress");
    tryApplyPendingSeekablePlayback();
    logProgressIfChanged("video:progress");
    scheduleReadyConfirmation("video:progress");
  }

  function tryApplyPendingSeekablePlayback() {
    if (!pendingPlayback || !Number.isFinite(duration.value) || duration.value <= 0) return;

    const targetTime = Math.min(
      pendingPlayback.position_seconds,
      Math.max(0, duration.value - 0.25),
    );
    if (!canSeekToTime(targetTime)) return;

    const playback = pendingPlayback;
    pendingPlayback = null;
    seekRestrictionMessage.value = "";
    void applyPlayback(playback, { syncPosition: true });
  }

  function handleBufferAppended(reason: string) {
    updateMediaMetrics();
    noteStallingProgress(reason);
    logProgressIfChanged(reason);
    scheduleReadyConfirmation(reason);
  }

  function setFatalMediaError(
    reason: string,
    message: string,
    data: Record<string, unknown> = {},
  ) {
    stallingTimedOut = false;
    clearReadyConfirmation();
    setMediaHealthState("error", reason, data);
    errorMessage.value = message;
  }

  function setStallingRecoveryHandler(handler: (() => boolean) | null) {
    stallingRecoveryHandler = handler;
  }

  function canPlayNativeHls() {
    return Boolean(videoRef.value?.canPlayType("application/vnd.apple.mpegurl"));
  }

  onBeforeUnmount(() => {
    cleanupPlayer();
  });

  return {
    videoRef,
    sourceUrl,
    appliedUrl,
    playerState,
    mediaHealthState,
    errorMessage,
    currentTime,
    duration,
    bufferedRanges,
    seekableRanges,
    canSeek,
    seekRestrictionMessage,
    volume,
    timelineLabel,
    progressPercent,
    bufferedProgressPercent,
    bufferedRangePercents,
    bufferAhead,
    collectMediaMetrics,
    loadSource,
    applyPlayback,
    seekToPercent,
    setVolume,
    handleVideoEvent,
    handleVideoError,
    handleTimeUpdate,
    handleProgress,
    handleBufferAppended,
    setFatalMediaError,
    setStallingRecoveryHandler,
    canPlayNativeHls,
  };
}

export type NativeVideoCore = ReturnType<typeof useNativeVideoCore>;
