import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { computed, createRenderer, effectScope, h, nextTick, reactive, ref } from 'vue';
import { createI18n } from 'vue-i18n';
import en from '../src/infra/i18n/locales/en';
import zhCN from '../src/infra/i18n/locales/zh-CN';
import { BilibiliDanmakuSession } from '../src/features/room/danmaku/bilibiliSession';
import { DEFAULT_BILIBILI_DANMAKU, normalizeBilibiliDanmaku, useBilibiliDanmakuSettings } from '../src/features/room/composables/useBilibiliDanmakuSettings';
import SettingsTab from '../src/features/room/components/workspace/RoomSettingsTab.vue';
import type { BilibiliDanmakuSegment } from '../src/infra/bilibili-desktop';

const flush = async () => { await nextTick(); await setImmediate(); };
const segment = (cid: number, index: number): BilibiliDanmakuSegment => ({
  cid, index, comments: [{ id: `${cid}:${index}`, time: (index - 1) * 360, mode: 1, size: 25, color: 0xffffff, text: 'Test' }],
  skipped: 0, closed: false,
});

test('room danmaku loads by media time, prefetches the next boundary and caches empty segments', async t => {
  const calls: number[] = [], displays: string[][] = [];
  const session = new BilibiliDanmakuSession(async (cid, index) => {
    calls.push(index); return index === 2 ? { ...segment(cid, index), comments: [] } : segment(cid, index);
  }, comments => displays.push(comments.map(item => item.id)), () => assert.fail('Unexpected error'));
  t.after(() => session.stop());
  session.start(123, 1000); await flush();
  assert.deepEqual(calls, [1]);
  session.update(350); await flush();
  assert.deepEqual(calls, [1, 2]);
  session.update(365); await flush();
  assert.deepEqual(calls, [1, 2]);
  session.update(725); await flush();
  assert.deepEqual(calls, [1, 2, 3]);
  assert.deepEqual(displays.at(-1), ['123:1', '123:3']);
});

test('old video results are discarded after switching source and stopping clears presentation', async () => {
  const jobs: Array<{ cid: number; index: number; finish: (value: BilibiliDanmakuSegment) => void }> = [];
  const displays: number[] = [];
  const session = new BilibiliDanmakuSession((cid, index) => new Promise(resolve => {
    jobs.push({ cid, index, finish: resolve });
  }), (_comments, cid) => displays.push(cid), () => assert.fail('Stale request must be ignored'));
  session.start(123, 1000);
  session.start(456, 1000);
  jobs[0]!.finish(segment(123, 1)); await flush();
  assert.equal(displays.includes(123), false);
  jobs[1]!.finish(segment(456, 1)); await flush();
  assert.equal(displays.at(-1), 456);
  session.stop();
  assert.equal(displays.at(-1), 0);
});

test('rapid seeking bounds concurrent segment loads to two and resumes at the latest position', async () => {
  const jobs: Array<{ index: number; finish: () => void }> = [];
  let active = 0, maximum = 0;
  const session = new BilibiliDanmakuSession((cid, index) => new Promise(resolve => {
    maximum = Math.max(maximum, ++active);
    jobs.push({ index, finish: () => { active--; resolve(segment(cid, index)); } });
  }), () => {}, () => assert.fail('Unexpected error'));
  session.start(123, 4000);
  session.update(350); session.update(1800); session.update(2500);
  assert.equal(jobs.length, 2);
  jobs[0]!.finish(); await flush();
  assert.equal(jobs[2]!.index, 7);
  assert.equal(maximum, 2);
  session.stop();
  jobs.slice(1).forEach(job => job.finish()); await flush();
});

test('a failed paused video retries, settings updates preserve retries, and disabling pauses network work', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  let calls = 0, errors = 0;
  const session = new BilibiliDanmakuSession(async (cid, index) => {
    if (++calls < 3) throw new Error('network');
    return segment(cid, index);
  }, () => {}, () => { errors++; });
  t.after(() => session.stop());
  session.start(123, 100); await flush();
  assert.equal(calls, 1);
  session.setEnabled(true);
  t.mock.timers.tick(10000); await flush();
  assert.equal(calls, 2);
  assert.equal(errors, 1);
  session.setEnabled(false);
  t.mock.timers.tick(30000); await flush();
  assert.equal(calls, 2);
  session.setEnabled(true); await flush();
  assert.equal(calls, 3);
  session.stop();
  t.mock.timers.tick(30000); await flush();
  assert.equal(calls, 3);
});

test('Bilibili preferences normalize safely and persist independently by user and room', async () => {
  const storage = new Map<string, string>();
  globalThis.localStorage = { getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => { storage.set(key, value); } } as Storage;
  assert.deepEqual(normalizeBilibiliDanmaku(null), DEFAULT_BILIBILI_DANMAKU);
  assert.equal(normalizeBilibiliDanmaku({ density: -2, fontScale: 99, opacity: NaN }).density, 0);
  assert.equal(normalizeBilibiliDanmaku({ fontScale: 99 }).fontScale, 1.2);
  const room = ref(1), user = ref(7);
  const scope = effectScope();
  const preferences = scope.run(() => useBilibiliDanmakuSettings(computed(() => room.value), computed(() => user.value)))!;
  preferences.setBilibiliDanmakuSettings({ ...DEFAULT_BILIBILI_DANMAKU, density: 0.5 });
  user.value = 8; await nextTick();
  assert.equal(preferences.bilibiliDanmakuSettings.value.density, 1);
  user.value = 7; await nextTick();
  assert.equal(preferences.bilibiliDanmakuSettings.value.density, 0.5);
  room.value = 2; await nextTick();
  assert.equal(preferences.bilibiliDanmakuSettings.value.density, 1);
  scope.stop();
});

test('settings save and cancel Bilibili preferences independently of room chat danmaku', async () => {
  const renderer = createRenderer<any, any>({ patchProp() {}, insert() {}, remove() {}, createElement: () => ({}),
    createText: () => ({}), createComment: () => ({}), setText() {}, setElementText() {}, parentNode: () => null, nextSibling: () => null });
  const props = reactive({ room: { id: 1, name: 'Room', owner_id: 1, visibility: 'public' as const },
    localSyncStrategy: 'adaptive-speed' as const, localSyncOptions: [], danmakuEnabled: true,
    danmakuOpacity: 1, danmakuSpeed: 1, bilibiliDanmaku: { ...DEFAULT_BILIBILI_DANMAKU } });
  const saved: any[] = [];
  const app = renderer.createApp({ setup: () => () => h(SettingsTab, { ...props, onSave: value => saved.push(value) }) });
  app.use(createI18n({ legacy: false, locale: 'en', messages: { en } }));
  app.mount({});
  const state = (app as any)._instance.subTree.component.setupState;
  assert.equal(state.actionsDisabled, true);
  state.setDraftField('bilibiliDanmaku', { ...DEFAULT_BILIBILI_DANMAKU, fontScale: 1.2, density: 0.5 });
  assert.equal(state.actionsDisabled, false);
  assert.equal(props.bilibiliDanmaku.fontScale, 1);
  state.save();
  assert.equal(saved[0].bilibiliDanmaku.fontScale, 1.2);
  assert.equal(saved[0].danmakuEnabled, true);
  state.resetDraft();
  assert.equal(state.draft.bilibiliDanmaku.fontScale, 1);
  assert.equal(state.actionsDisabled, true);
  assert.equal(en.room.settings.danmakuSection, 'Room danmaku');
  assert.equal(zhCN.room.settings.danmakuSection, '房间弹幕');
  assert.deepEqual(Object.keys(en.room.settings).sort(), Object.keys(zhCN.room.settings).sort());
  app.unmount();
});
