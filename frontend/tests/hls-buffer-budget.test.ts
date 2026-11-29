import assert from 'node:assert/strict';
import { test } from 'node:test';
import Hls from 'hls.js';
import { bindHlsBufferBudget } from '../src/features/room/video/hlsBufferBudget';
import { ROOM_PLAYER_CONFIG } from '../src/features/room/video/playerConfig';

function fixture() {
  const listeners = new Map<string, Array<(event: string, data: any) => void>>();
  const logs: Array<{ event: string; data: any }> = [];
  const flushes: Array<{ startOffset: number; endOffset: number; type: string | null }> = [];
  const video = { currentTime: 0, seeking: false, ended: false, error: null };
  const instance = {
    config: { ...ROOM_PLAYER_CONFIG.hls },
    on(event: string, listener: (event: string, data: any) => void) {
      listeners.set(event, [...listeners.get(event) ?? [], listener]);
    },
    trigger(event: string, data: any) {
      if (event === Hls.Events.BUFFER_FLUSHING) flushes.push(data);
      for (const listener of listeners.get(event) ?? []) listener(event, data);
    },
  };
  bindHlsBufferBudget(instance as unknown as Hls, video as HTMLVideoElement, {
    recoveryBufferSeconds: 10, epsilonSeconds: 0.05,
    writeLog: (event, data) => logs.push({ event, data }),
  });
  instance.trigger(Hls.Events.LEVEL_LOADED, { details: { live: false } });
  return {
    instance, video, logs, flushes,
    append(ranges: number[][], type = 'video') {
      instance.trigger(Hls.Events.BUFFER_APPENDED, { type, frag: { duration: 4.6 }, timeRanges: {
        [type]: { length: ranges.length, start: (index: number) => ranges[index]![0], end: (index: number) => ranges[index]![1] },
      } });
    },
    flushed() {
      for (const type of ['audio', 'video', 'audiovideo']) instance.trigger(Hls.Events.BUFFER_FLUSHED, { type });
    },
  };
}

test('a healthy buffer retains the full configured goal on every browser', () => {
  const f = fixture();
  for (const end of [17, 77, 153, 261, 281, 301]) f.append([[0.02133, end]]);
  assert.equal(f.instance.config.maxBufferLength, 300);
  assert.equal(f.instance.config.maxMaxBufferLength, 600);
  assert.deepEqual(f.flushes, []);
});

test('silent forward eviction backs off and trims distant fragments without touching playback', () => {
  const f = fixture();
  f.append([[0.02133, 281.08972]]);
  f.append([[0.02133, 261.74037], [288.68439, 293.27106]]);
  assert.equal(f.instance.config.maxBufferLength, 222);
  assert.equal(f.instance.config.maxMaxBufferLength, 222);
  assert.deepEqual(f.flushes, [{ startOffset: 222, endOffset: Infinity, type: null }]);
  assert.equal(f.logs.find(row => row.event === 'hls:bufferBudgetReduced')?.data.reason, 'forwardBufferLoss');
  assert.equal(f.video.currentTime, 0);
  assert.equal(f.video.seeking, false);
  f.flushed();
  for (let index = 0; index < 20; index++) f.append([[0.02133, 222]]);
  assert.equal(f.flushes.length, 1, 'a paused stream must not refill up to the old 300 second target');
  f.video.currentTime = 30;
  f.append([[20, 252]]);
  f.append([[20, 254]]);
  assert.equal(f.instance.config.maxBufferLength, 222);
  assert.equal(f.flushes.length, 1, 'normal playback and replenishment must continue');
  assert.equal(ROOM_PLAYER_CONFIG.hls.maxBufferLength, 300);
  assert.equal(fixture().instance.config.maxBufferLength, 300, 'a new source gets its own budget');
});

test('audio and video histories stay separate and timestamp rounding is ignored', () => {
  const f = fixture();
  f.append([[0, 281]], 'video');
  f.append([[0, 250]], 'audio');
  f.append([[0, 285]], 'video');
  f.append([[0, 249.99998]], 'audio');
  assert.deepEqual(f.flushes, []);
});

test('back-buffer eviction and a newly discovered future gap do not lower the budget', () => {
  const f = fixture();
  f.video.currentTime = 100;
  f.append([[0, 260]]);
  f.append([[90, 270], [288, 293]]);
  assert.deepEqual(f.flushes, []);
});

test('intentional flushes and seeks reset observation rather than reporting memory pressure', () => {
  const f = fixture();
  f.append([[0, 281]]);
  f.instance.trigger(Hls.Events.BUFFER_FLUSHING, { type: null, startOffset: 200, endOffset: Infinity });
  f.append([[0, 200]]);
  f.flushed();
  f.append([[0, 200]]);
  assert.equal(f.instance.config.maxBufferLength, 300);
  f.video.seeking = true;
  f.append([[0, 50]]);
  f.video.seeking = false;
  f.video.currentTime = 600;
  f.append([[600, 650]]);
  assert.equal(f.instance.config.maxBufferLength, 300);
  assert.equal(f.flushes.length, 1);
});

test('live playlist sliding windows do not trigger VOD budget adaptation', () => {
  const f = fixture();
  f.instance.trigger(Hls.Events.LEVEL_LOADED, { details: { live: true } });
  f.append([[0, 281]]);
  f.append([[0, 261], [288, 293]]);
  assert.deepEqual(f.flushes, []);
});

test('subsequent pressure can reduce the per-stream goal again while preserving a safe prefix', () => {
  const f = fixture();
  f.append([[0, 281]]);
  f.append([[0, 261], [288, 293]]);
  f.flushed();
  f.video.currentTime = 10;
  f.append([[0, 232]]);
  f.append([[0, 200], [220, 235]]);
  assert.equal(f.instance.config.maxBufferLength, 161);
  assert.deepEqual(f.flushes.at(-1), { startOffset: 171, endOffset: Infinity, type: null });
  assert.equal(f.flushes.length, 2);
});

test('pressure next to the playhead never flushes the remaining recovery buffer', () => {
  const f = fixture();
  f.append([[0, 40]]);
  f.append([[0, 8], [35, 45]]);
  assert.deepEqual(f.flushes, []);
});
