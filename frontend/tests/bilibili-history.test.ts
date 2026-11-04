import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createRenderer, h, nextTick, reactive } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { createI18n } from 'vue-i18n';
import en from '../src/infra/i18n/locales/en';

const storage = new Map<string, string>();
globalThis.localStorage = { getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => { storage.set(key, value); },
  removeItem: (key: string) => { storage.delete(key); } } as Storage;
const events = new EventTarget();
globalThis.window = { setTimeout, clearTimeout, setInterval, clearInterval,
  addEventListener: events.addEventListener.bind(events),
  location: { origin: 'http://localhost:5173', hostname: 'localhost', host: 'localhost:5173',
    protocol: 'http:', port: '5173', pathname: '/rooms/1', search: '', hash: '', assign() {} } } as any;

const history = { bvid: 'BV1WvHX61Eu3', page: 16, cid: 99 };
const metadata = { bvid: history.bvid, title: 'Video', pages: [
  { cid: 1, page: 1, title: 'One', durationSeconds: 10 },
  { cid: 99, page: 17, title: 'Restored by CID', durationSeconds: 20 },
] };
const bridge: any = {};
const flush = async () => { await nextTick(); await setImmediate(); await nextTick(); };

async function fixture(t: TestContext, saved: unknown = history) {
  const previousBridge = window.icinemaBilibili;
  window.icinemaBilibili = bridge;
  const calls = { get: 0, put: [] as any[], resolve: 0, selections: [] as any[] };
  bridge.status = async () => ({ loggedIn: true, name: 'Test' });
  bridge.videoInfo = async () => metadata;
  bridge.resolve = async (_token: string, bvid: string, cid: number) => {
    calls.resolve++; return { bvid, cid, page: 17, mpd: 'private', duration: 20 };
  };
  bridge.onLoginComplete = () => () => {};
  const { default: Control } = await import('../src/features/room/components/BilibiliAccountControl.vue');
  const { http } = await import('../src/infra/http/client');
  const { useAuthStore } = await import('../src/stores/auth.store');
  const pinia = createPinia();
  setActivePinia(pinia);
  const auth = useAuthStore();
  auth.me = { id: 7 } as any;
  auth.fetchMe = async () => auth.me!;
  localStorage.setItem('access_token', 'test-token');
  t.mock.method(http, 'get', async () => { calls.get++; return { data: saved }; });
  t.mock.method(http, 'put', async (_url: string, data: any) => { calls.put.push(data); return { data }; });
  const renderer = createRenderer<any, any>({ patchProp() {}, insert() {}, remove() {},
    createElement: () => ({}), createText: () => ({}), createComment: () => ({}), setText() {},
    setElementText() {}, parentNode: () => null, nextSibling: () => null });
  const props = reactive({ active: true, roomId: 1, canSelect: true });
  const app = renderer.createApp({ setup: () => () => h(Control, { ...props,
    onSelectBilibili: (value: any) => calls.selections.push(value) }) });
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: 'en', messages: { en } }));
  app.mount({});
  const state = (app as any)._instance.subTree.component.setupState;
  t.after(() => { app.unmount(); window.icinemaBilibili = previousBridge; });
  return { calls, props, state, auth, http };
}

test('room parsing restores the BV and watched CID without starting playback or repeated checks on panel reopen', async t => {
  const { calls, props, state } = await fixture(t);
  await flush();
  assert.equal(state.videoInput, history.bvid);
  assert.equal(state.selectedPage, 17); // The CID survives an upstream part-order change.
  assert.equal(state.videoInfo.title, 'Video');
  assert.equal(calls.resolve, 0);
  assert.deepEqual(calls.put, []);
  props.active = false; await flush(); props.active = true; await flush();
  assert.equal(calls.get, 1);
});

test('a late room-history response cannot replace text entered by the user', async t => {
  const { state, http } = await fixture(t);
  let finish!: (value: any) => void;
  t.mock.method(http, 'get', () => new Promise(resolve => { finish = resolve; }));
  await flush();
  state.updateVideoInput('BV1JneT6rEaG');
  finish({ data: history }); await flush();
  assert.equal(state.videoInput, 'BV1JneT6rEaG');
  assert.equal(state.videoInfo, null);
});

test('an old account metadata response is ignored after the iCinema account changes', async t => {
  const { state, auth, http } = await fixture(t);
  let finish!: (value: any) => void;
  bridge.videoInfo = () => new Promise(resolve => { finish = resolve; });
  await flush();
  t.mock.method(http, 'get', async () => ({ data: null }));
  auth.me = { id: 8 } as any; await flush();
  finish(metadata); await flush();
  assert.equal(state.videoInfo, null);
  assert.equal(state.videoInput, '');
});

test('parsing persists identity only and selecting a part is still an explicit action', async t => {
  const { calls, state } = await fixture(t, null);
  await flush();
  state.updateVideoInput(`https://www.bilibili.com/video/${history.bvid}/?p=17`);
  await state.parseVideoInput();
  assert.deepEqual(calls.put, [{ bvid: history.bvid, page: 17, cid: 99 }]);
  assert.equal(calls.resolve, 0);
  assert.deepEqual(calls.selections, []);
  await state.loadPage(17);
  assert.equal(calls.resolve, 1);
  assert.equal(calls.selections.length, 1);
});
