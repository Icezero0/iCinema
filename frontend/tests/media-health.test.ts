import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createRenderer, markRaw } from 'vue';
import { useNativeVideoCore, type NativeVideoCore } from '../src/features/room/video/useNativeVideoCore';
import { ROOM_PLAYER_CONFIG } from '../src/features/room/video/playerConfig';
import type { BufferedRange } from '../src/features/room/video/types';
import type { MediaEngineKind } from '../src/features/room/video/mediaEngineTypes';
import { hlsBufferingMode } from '../src/features/room/video/useHlsEngine';
import { readBufferedRanges, readSeekableRanges } from '../src/features/room/video/mediaUtils';

async function playerFixture(t: TestContext, kind: MediaEngineKind = 'hls', bufferingMode: 'application' | 'browser' = 'application') {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const previousWindow = globalThis.window;
  const previousMediaElement = globalThis.HTMLMediaElement;
  globalThis.window = { ...previousWindow, setTimeout, clearTimeout } as any;
  globalThis.HTMLMediaElement = { HAVE_METADATA: 1, HAVE_CURRENT_DATA: 2, HAVE_FUTURE_DATA: 3 } as any;
  let buffered: BufferedRange[] = [];
  const video = markRaw({
    currentTime: 0, duration: 1430.593, readyState: 1, networkState: 2,
    paused: true, ended: false, seeking: false, error: null as { code: number; message: string } | null,
    volume: 1, playbackRate: 1, src: '',
    buffered: { get length() { return buffered.length; }, start: (i: number) => buffered[i]!.start, end: (i: number) => buffered[i]!.end },
    seekable: { length: 1, start: () => 0, end: () => 1430.593 },
    load() {}, pause() { this.paused = true; }, async play() { this.paused = false; },
    removeAttribute() { this.src = ''; },
  });
  let core!: NativeVideoCore;
  const renderer = createRenderer<any, any>({
    patchProp() {}, insert() {}, remove() {}, createElement: () => ({}),
    createText: () => ({}), createComment: () => ({}), setText() {}, setElementText() {},
    parentNode: () => null, nextSibling: () => null,
  });
  const app = renderer.createApp({
    setup() { core = useNativeVideoCore({ writeLog() {}, config: { ...ROOM_PLAYER_CONFIG, readyConfirmDelayMs: 10 } }); return () => null; },
  });
  app.mount({});
  core.videoRef.value = video as unknown as HTMLVideoElement;
  t.after(() => {
    app.unmount();
    globalThis.window = previousWindow;
    globalThis.HTMLMediaElement = previousMediaElement;
  });
  await core.loadSource('https://media.example/test', null, kind, { attachMediaSource: false, bufferingMode });
  return { core, video, setBuffer: (ranges: BufferedRange[]) => { buffered = ranges; } };
}

test('paused HLS with a 166ms initial timestamp offset becomes ready without pressing play', async t => {
  const { core, video, setBuffer } = await playerFixture(t);
  setBuffer([{ start: 0.166, end: 40 }]);
  video.readyState = 4;
  core.handleBufferAppended('hls:bufferAppended');
  t.mock.timers.tick(10);
  assert.equal(video.currentTime, 0.166);
  assert.equal(video.paused, true);
  assert.equal(core.mediaHealthState.value, 'ready');
  assert.equal(core.bufferAhead.value, 39.834);
  t.mock.timers.tick(60000);
  assert.equal(core.mediaHealthState.value, 'ready');
  assert.equal(core.errorMessage.value, '');
  // A room paused at zero or the user dragging to the beginning must stay in playable data.
  await core.applyPlayback({ status: 'paused', position_seconds: 0, playback_rate: 1 }, { syncPosition: true });
  assert.equal(video.currentTime, 0.166);
  assert.equal(core.seekToPercent(0), 0.166);
});

test('a network stalled event with playable HLS or MP4 buffer does not block the room', async t => {
  for (const kind of ['hls', 'direct_video'] as const) {
    await t.test(kind, async sub => {
      const { core, video, setBuffer } = await playerFixture(sub, kind);
      video.readyState = 4;
      setBuffer([{ start: 0, end: 40 }]);
      core.handleVideoEvent('canplay');
      sub.mock.timers.tick(10);
      assert.equal(core.mediaHealthState.value, 'ready');
      core.handleVideoEvent('stalled');
      assert.equal(core.mediaHealthState.value, 'ready');
      sub.mock.timers.tick(60000);
      assert.equal(core.mediaHealthState.value, 'ready');
    });
  }
});

test('timeout rechecks playable buffer even if the browser omitted progress and canplay events', async t => {
  const { core, video, setBuffer } = await playerFixture(t, 'direct_video');
  video.readyState = 4;
  setBuffer([{ start: 0, end: 40 }]);
  // First timeout sees newly downloaded data, second one sees a buffer that stopped growing.
  t.mock.timers.tick(30000);
  t.mock.timers.tick(30000);
  t.mock.timers.tick(10);
  assert.equal(core.mediaHealthState.value, 'ready');
  assert.equal(core.errorMessage.value, '');
});

test('late buffer can recover from an application timeout but not a fatal decoder error', async t => {
  const { core, video, setBuffer } = await playerFixture(t);
  t.mock.timers.tick(30000);
  assert.equal(core.mediaHealthState.value, 'error');
  video.readyState = 4;
  setBuffer([{ start: 0, end: 40 }]);
  core.handleBufferAppended('lateBuffer');
  t.mock.timers.tick(10);
  assert.equal(core.mediaHealthState.value, 'ready');
  assert.equal(core.errorMessage.value, '');
  video.error = { code: 3, message: 'decode error' };
  core.handleVideoError();
  core.handleProgress();
  t.mock.timers.tick(10);
  assert.equal(core.mediaHealthState.value, 'error');
  assert.equal(core.errorMessage.value, 'decode error');
});

test('large gaps, missing data at a seek target and undecodable buffers still wait', async t => {
  const { core, video, setBuffer } = await playerFixture(t);
  video.readyState = 4;
  setBuffer([{ start: 5, end: 45 }]);
  core.handleBufferAppended('largeGap');
  t.mock.timers.tick(10);
  assert.equal(video.currentTime, 0);
  assert.equal(core.mediaHealthState.value, 'stalling');
  video.currentTime = 60;
  setBuffer([{ start: 60.166, end: 100 }]);
  core.handleProgress();
  t.mock.timers.tick(10);
  assert.equal(video.currentTime, 60);
  assert.equal(core.mediaHealthState.value, 'stalling');
  video.currentTime = 70;
  video.readyState = 2;
  core.handleVideoEvent('waiting');
  t.mock.timers.tick(10);
  assert.equal(core.mediaHealthState.value, 'stalling');
});

test('normal MP4, local files and Bilibili DASH time zero is not changed by HLS startup alignment', async t => {
  for (const kind of ['direct_video', 'local_video', 'bilibili_dash'] as const) {
    await t.test(kind, async sub => {
      const { core, video, setBuffer } = await playerFixture(sub, kind);
      video.readyState = 4;
      setBuffer([{ start: 0.166, end: 40 }]);
      core.handleProgress();
      assert.equal(video.currentTime, 0);
      setBuffer([{ start: 0, end: 40 }]);
      core.handleProgress();
      sub.mock.timers.tick(10);
      assert.equal(core.mediaHealthState.value, 'ready');
    });
  }
});

test('HLS prefers standard MSE on Safari while recognizing MMS-only browsers', () => {
  class StandardMediaSource {}
  class ManagedMediaSource {}
  assert.equal(hlsBufferingMode({ MediaSource: StandardMediaSource, ManagedMediaSource }), 'application');
  assert.equal(hlsBufferingMode({ ManagedMediaSource }), 'browser');
  assert.equal(hlsBufferingMode({ MediaSource: StandardMediaSource }), 'application');
  assert.equal(hlsBufferingMode({ WebKitMediaSource: StandardMediaSource }), 'application');
});

test('browser-controlled HLS can become ready with a small decodable buffer without forcing playback', async t => {
  const { core, video, setBuffer } = await playerFixture(t, 'hls', 'browser');
  video.readyState = 3;
  setBuffer([{ start: 0, end: 3 }]);
  core.handleVideoEvent('canplay');
  t.mock.timers.tick(10);
  assert.equal(core.mediaHealthState.value, 'ready');
  assert.equal(video.paused, true);
  assert.equal(core.collectMediaMetrics().bufferingMode, 'browser');
  t.mock.timers.tick(60000);
  assert.equal(core.mediaHealthState.value, 'ready');
  assert.equal(core.errorMessage.value, '');
});

test('managed buffering still requires decodable future data and a real buffer', async t => {
  const { core, video, setBuffer } = await playerFixture(t, 'hls', 'browser');
  video.readyState = 2;
  setBuffer([{ start: 0, end: 3 }]);
  core.handleProgress();
  t.mock.timers.tick(10);
  assert.equal(core.mediaHealthState.value, 'stalling');
  video.readyState = 3;
  setBuffer([{ start: 0, end: 0 }]);
  core.handleVideoEvent('canplay');
  t.mock.timers.tick(10);
  assert.equal(core.mediaHealthState.value, 'stalling');
});

test('standard MSE retains the configured recovery buffer goal', async t => {
  const { core, video, setBuffer } = await playerFixture(t);
  video.readyState = 3;
  setBuffer([{ start: 0, end: 3 }]);
  core.handleVideoEvent('canplay');
  t.mock.timers.tick(10);
  assert.equal(core.mediaHealthState.value, 'stalling');
  setBuffer([{ start: 0, end: 12 }]);
  core.handleProgress();
  t.mock.timers.tick(10);
  assert.equal(core.mediaHealthState.value, 'ready');
});

test('transient Safari waiting events do not create a room pause/resume loop', async t => {
  const { core, video, setBuffer } = await playerFixture(t, 'hls', 'browser');
  video.readyState = 3;
  setBuffer([{ start: 0, end: 3 }]);
  core.handleVideoEvent('canplay');
  t.mock.timers.tick(10);
  await core.applyPlayback({ status: 'playing', position_seconds: 0, playback_rate: 1 }, { syncPosition: false });
  for (let index = 0; index < 5; index++) {
    video.readyState = 2;
    core.handleVideoEvent('waiting');
    t.mock.timers.tick(100);
    assert.equal(core.mediaHealthState.value, 'ready');
    video.readyState = 3;
    core.handleVideoEvent('canplay');
    t.mock.timers.tick(400);
    assert.equal(core.mediaHealthState.value, 'ready');
    assert.equal(core.playerState.value, 'playing');
  }
  // No future data for the full confirmation delay is a real stall.
  video.readyState = 2;
  core.handleVideoEvent('waiting');
  t.mock.timers.tick(ROOM_PLAYER_CONFIG.waitingConfirmDelayMs);
  assert.equal(core.mediaHealthState.value, 'stalling');
  video.readyState = 3;
  core.handleProgress();
  t.mock.timers.tick(10);
  assert.equal(core.mediaHealthState.value, 'ready');
});

test('waiting with healthy decoded future data does not revoke an already-ready standard MSE source', async t => {
  const { core, video, setBuffer } = await playerFixture(t);
  video.readyState = 3;
  setBuffer([{ start: 0, end: 12 }]);
  core.handleProgress(); t.mock.timers.tick(10);
  video.currentTime = 10;
  core.handleVideoEvent('waiting');
  t.mock.timers.tick(1000);
  assert.equal(core.mediaHealthState.value, 'ready');
});

test('a late play promise and queued play event cannot undo a newer pause', async t => {
  const { core, video } = await playerFixture(t);
  let resolvePlay!: () => void;
  video.play = () => { video.paused = false; return new Promise<void>(resolve => { resolvePlay = resolve; }); };
  const playing = core.applyPlayback({ status: 'playing', position_seconds: 0, playback_rate: 1 }, { syncPosition: false });
  await core.applyPlayback({ status: 'paused', position_seconds: 0, playback_rate: 1 }, { syncPosition: false });
  resolvePlay(); await playing;
  core.handleVideoEvent('play');
  assert.equal(core.playerState.value, 'paused');
  assert.equal(video.paused, true);
});

test('rejected older play request does not overwrite a newer successful play or source change', async t => {
  const { core, video } = await playerFixture(t);
  let rejectFirst!: (reason: Error) => void;
  video.play = () => { video.paused = false; return new Promise<void>((_resolve, reject) => { rejectFirst = reject; }); };
  const first = core.applyPlayback({ status: 'playing', position_seconds: 0, playback_rate: 1 }, { syncPosition: false });
  video.play = async () => { video.paused = false; };
  await core.applyPlayback({ status: 'playing', position_seconds: 0, playback_rate: 1 }, { syncPosition: false });
  rejectFirst(new Error('interrupted')); await first;
  assert.equal(core.playerState.value, 'playing');
  await core.loadSource('', null, 'hls');
  assert.equal(core.playerState.value, 'idle');
});

test('a newer pause cancels playback deferred until metadata is available', async t => {
  const { core, video } = await playerFixture(t);
  video.duration = 0;
  await core.applyPlayback({ status: 'playing', position_seconds: 30, playback_rate: 1 }, { syncPosition: true });
  await core.applyPlayback({ status: 'paused', position_seconds: 0, playback_rate: 1 }, { syncPosition: false });
  video.duration = 100;
  core.handleVideoEvent('loadedmetadata');
  await Promise.resolve();
  assert.equal(video.paused, true);
  assert.equal(core.playerState.value, 'paused');
});

test('buffer and seek ranges retain the media timeline precision', async t => {
  const { video, setBuffer } = await playerFixture(t);
  const start = 1 / 6, end = 600.000123456;
  setBuffer([{ start, end }]);
  assert.deepEqual(readBufferedRanges(video as unknown as HTMLVideoElement), [{ start, end }]);
  video.seekable = { length: 1, start: () => start, end: () => end };
  assert.deepEqual(readSeekableRanges(video as unknown as HTMLVideoElement), [{ start, end }]);
});

test('rounded browser playhead values cannot cause repeated startup alignment seeks', async t => {
  const { core, video, setBuffer } = await playerFixture(t);
  let time = 0, seeks = 0;
  Object.defineProperty(video, 'currentTime', { get: () => time, set: (value: number) => {
    seeks++; time = Math.floor(value * 600) / 600;
  } });
  video.readyState = 3;
  setBuffer([{ start: 1 / 6 + 0.0000001, end: 300 }]);
  core.handleProgress();
  t.mock.timers.tick(10);
  for (let index = 0; index < 10; index++) {
    core.handleProgress(); core.handleTimeUpdate();
    t.mock.timers.tick(30);
  }
  assert.equal(seeks, 1);
  assert.equal(core.mediaHealthState.value, 'ready');
});

test('a playhead advancing between reads never triggers a corrective seek during metric updates', async t => {
  for (const kind of ['hls', 'direct_video', 'local_video', 'bilibili_dash'] as const) {
    await t.test(kind, async sub => {
      const { core, video, setBuffer } = await playerFixture(sub, kind);
      video.readyState = 4;
      setBuffer([{ start: 0.021333333333333333, end: 288.68439 }]);
      core.handleProgress(); sub.mock.timers.tick(10);
      await core.applyPlayback({ status: 'playing', position_seconds: 0, playback_rate: 1 }, { syncPosition: false });

      // The Safari trace advances by a few microseconds between consecutive getter reads.
      // Assigning even that tiny difference starts an asynchronous seek in the media element.
      let time = 0.034421918;
      const seekWrites: number[] = [];
      Object.defineProperty(video, 'currentTime', {
        get() { const value = time; if (!video.paused && !video.seeking) time += 0.000003; return value; },
        set(value: number) { seekWrites.push(value); time = value; video.seeking = true; },
      });
      for (let index = 0; index < 60; index++) {
        time += 0.05;
        core.handleTimeUpdate();
        core.handleProgress();
        core.handleBufferAppended('hls:bufferAppended');
        sub.mock.timers.tick(50);
      }
      assert.deepEqual(seekWrites, [], 'reading progress must not write the playhead back to an older value');
      assert.equal(core.mediaHealthState.value, 'ready');
      assert.equal(core.playerState.value, 'playing');
      assert.equal(video.seeking, false);
      assert.ok(core.currentTime.value > 3);
    });
  }
});

test('HLS internal seeks inside a buffered range do not report room stalling', async t => {
  const { core, video, setBuffer } = await playerFixture(t);
  video.readyState = 3;
  setBuffer([{ start: 0, end: 300 }]);
  core.handleProgress(); t.mock.timers.tick(10);
  await core.applyPlayback({ status: 'playing', position_seconds: 0, playback_rate: 1 }, { syncPosition: false });
  for (let index = 0; index < 4; index++) {
    video.currentTime = 4.46 + index * 0.01;
    video.seeking = true;
    core.handleVideoEvent('seeking');
    assert.equal(core.mediaHealthState.value, 'ready');
    t.mock.timers.tick(100);
    video.seeking = false;
    core.handleVideoEvent('seeked');
    t.mock.timers.tick(500);
    assert.equal(core.mediaHealthState.value, 'ready');
    assert.equal(core.playerState.value, 'playing');
  }
  video.currentTime = 400; video.seeking = true;
  core.handleVideoEvent('seeking');
  assert.equal(core.mediaHealthState.value, 'stalling');
});

test('waiting only reports a stall after actual playhead progress stops', async t => {
  const { core, video, setBuffer } = await playerFixture(t);
  video.readyState = 3;
  setBuffer([{ start: 0, end: 300 }]);
  core.handleProgress(); t.mock.timers.tick(10);
  await core.applyPlayback({ status: 'playing', position_seconds: 0, playback_rate: 1 }, { syncPosition: false });
  video.readyState = 2;
  core.handleVideoEvent('waiting');
  for (let index = 0; index < 4; index++) {
    t.mock.timers.tick(200);
    video.currentTime += 0.2;
    core.handleTimeUpdate();
    t.mock.timers.tick(150);
    assert.equal(core.mediaHealthState.value, 'ready');
  }
  t.mock.timers.tick(ROOM_PLAYER_CONFIG.waitingConfirmDelayMs);
  assert.equal(core.mediaHealthState.value, 'stalling');
});

test('queued pause events cannot turn an actually playing video into a paused UI state', async t => {
  const { core, video } = await playerFixture(t);
  await core.applyPlayback({ status: 'playing', position_seconds: 0, playback_rate: 1 }, { syncPosition: false });
  core.handleVideoEvent('pause');
  assert.equal(video.paused, false);
  assert.equal(core.playerState.value, 'playing');
  video.paused = true;
  core.handleVideoEvent('pause');
  assert.equal(core.playerState.value, 'paused');
});

test('nearby segment boundaries use the range containing the playhead rather than an exhausted prior range', async t => {
  const { core, video, setBuffer } = await playerFixture(t);
  video.readyState = 3;
  video.currentTime = 4.4661779;
  setBuffer([{ start: 0, end: 4.45 }, { start: 4.46, end: 300 }]);
  core.handleProgress(); t.mock.timers.tick(10);
  assert.equal(core.mediaHealthState.value, 'ready');
  assert.ok(core.bufferAhead.value > 295);
  assert.ok(core.collectMediaMetrics().bufferAhead > 295);
  video.seeking = true;
  core.handleVideoEvent('seeking');
  assert.equal(core.mediaHealthState.value, 'ready');
  video.seeking = false;
  core.handleVideoEvent('seeked'); t.mock.timers.tick(500);
  assert.equal(core.mediaHealthState.value, 'ready');

  // A real hole must remain a wait even if much more media is buffered later.
  setBuffer([{ start: 0, end: 4.45 }, { start: 10, end: 300 }]);
  video.seeking = true;
  core.handleVideoEvent('seeking');
  assert.equal(core.mediaHealthState.value, 'stalling');
  assert.equal(core.bufferAhead.value, 0);
});

test('MP4, local files and Bilibili still report real stalls and recover after data arrives', async t => {
  for (const kind of ['direct_video', 'local_video', 'bilibili_dash'] as const) {
    await t.test(kind, async sub => {
      const { core, video, setBuffer } = await playerFixture(sub, kind);
      video.readyState = 4;
      setBuffer([{ start: 0, end: 40 }]);
      core.handleProgress(); sub.mock.timers.tick(10);
      await core.applyPlayback({ status: 'playing', position_seconds: 0, playback_rate: 1 }, { syncPosition: false });
      video.currentTime = 39.9;
      video.readyState = 2;
      core.handleVideoEvent('waiting');
      sub.mock.timers.tick(ROOM_PLAYER_CONFIG.waitingConfirmDelayMs - 1);
      assert.equal(core.mediaHealthState.value, 'ready');
      sub.mock.timers.tick(1);
      assert.equal(core.mediaHealthState.value, 'stalling');
      video.readyState = 4;
      setBuffer([{ start: 0, end: 70 }]);
      core.handleProgress(); sub.mock.timers.tick(10);
      assert.equal(core.mediaHealthState.value, 'ready');
      assert.equal(video.paused, false);
    });
  }
});

test('switching sources cancels a waiting confirmation from the previous source', async t => {
  const { core, video, setBuffer } = await playerFixture(t);
  video.readyState = 4;
  setBuffer([{ start: 0, end: 40 }]);
  core.handleProgress(); t.mock.timers.tick(10);
  video.readyState = 2;
  core.handleVideoEvent('waiting');
  t.mock.timers.tick(100);
  await core.loadSource('https://media.example/new.mp4', null, 'direct_video', { attachMediaSource: false });
  video.readyState = 4;
  core.handleVideoEvent('canplay'); t.mock.timers.tick(10);
  assert.equal(core.mediaHealthState.value, 'ready');
  video.readyState = 2;
  t.mock.timers.tick(ROOM_PLAYER_CONFIG.waitingConfirmDelayMs);
  assert.equal(core.mediaHealthState.value, 'ready', 'an old waiting event must not mark the replacement source stalling');
});

test('Bilibili streaming recovery remains active after a confirmed stall', async t => {
  const { core, video, setBuffer } = await playerFixture(t, 'bilibili_dash');
  video.readyState = 4;
  setBuffer([{ start: 0, end: 40 }]);
  core.handleProgress(); t.mock.timers.tick(10);
  await core.applyPlayback({ status: 'playing', position_seconds: 0, playback_rate: 1 }, { syncPosition: false });
  video.currentTime = 39.9; video.readyState = 2;
  let retries = 0;
  core.setStallingRecoveryHandler(() => { retries++; return true; });
  core.handleVideoEvent('waiting');
  t.mock.timers.tick(ROOM_PLAYER_CONFIG.waitingConfirmDelayMs);
  t.mock.timers.tick(ROOM_PLAYER_CONFIG.stallingToErrorMs);
  assert.equal(retries, 1);
  assert.equal(core.mediaHealthState.value, 'stalling');
  assert.equal(core.errorMessage.value, '');
  video.readyState = 4; setBuffer([{ start: 0, end: 80 }]);
  core.handleProgress(); t.mock.timers.tick(10);
  assert.equal(core.mediaHealthState.value, 'ready');
});
