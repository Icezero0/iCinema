import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { computed, createRenderer, effectScope, h, nextTick, reactive, ref } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { createI18n } from 'vue-i18n';
import en from '../src/infra/i18n/locales/en';

const storage = new Map<string, string>();
globalThis.localStorage = { getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => { storage.set(key, value); },
  removeItem: (key: string) => { storage.delete(key); } } as Storage;
const browserEvents = new EventTarget();
globalThis.window = { setTimeout, clearTimeout, addEventListener: browserEvents.addEventListener.bind(browserEvents),
  location: { origin: 'http://localhost:5173', hostname: 'localhost',
  host: 'localhost:5173', protocol: 'http:', port: '5173', pathname: '/rooms/1', search: '', hash: '' } } as any;
const flush = async () => { await nextTick(); await setImmediate(); await nextTick(); };
const work = (id = '629702767971139589') => ({ id, title: id, category: 'Movies', year: '', area: '',
  poster: '', remarks: '', updated_at: '', description: '', director: '', cast: '', ignored_groups: [],
  lines: [{ key: 'group', name: 'jlm3u8', episodes: [
    { key: 'a'.repeat(64), label: 'Season 1 Episode 1', url: 'https://example.com/a.m3u8', can_expand: true },
    { key: 'b'.repeat(64), label: 'Season 2 Episode 1', url: 'https://example.com/b.m3u8', can_expand: true },
  ] }] });
const line = (key: string) => ({ key, name: key, source_id: key, url: `https://example.com/${key}.m3u8`, smart: false });
const version = 'c'.repeat(64);
const categories = [
  { id: '3', parent_id: '0', name: '动漫' }, { id: '302', parent_id: '3', name: '日本动漫' },
  { id: '7', parent_id: '0', name: 'AI制作' }, { id: '701', parent_id: '7', name: 'AI漫剧' },
];
async function fixture(t: TestContext, panel = false, initial: { current?: any; active?: boolean; favorite?: any } = {}) {
  const pinia = createPinia(); setActivePinia(pinia);
  const { http } = await import('../src/infra/http/client');
  const calls: Array<{ url: string; options: any }> = [];
  const saved = new Map<string, Map<string, any>>();
  const writes: Array<{ url: string; favorite: boolean }> = [];
  function roomFavorites(room: string) {
    if (!saved.has(room)) saved.set(room, new Map());
    return saved.get(room)!;
  }
  if (initial.favorite) roomFavorites('1').set(initial.favorite.id, initial.favorite);
  const fetch = t.mock.method(http, 'get', async (url: string, options: any) => {
    calls.push({ url, options });
    const match = url.match(/\/rooms\/(\d+)\/favorites$/);
    if (match) {
      const rows = roomFavorites(match[1]!);
      return { data: { ids: [...rows.keys()], items: [...rows.values()], total: rows.size, page: 1, page_count: rows.size ? 1 : 0 } };
    }
    return { data: url.endsWith('/categories') ? { categories }
      : url.endsWith('/playback') ? { lines: [line('one'), line('two')], version }
      : url.endsWith('/search') ? { page: 1, page_count: 2, total: 21, page_size: 20, categories, items: [work()] } : work(url.split('/').pop()) };
  });
  t.mock.method(http, 'put', async (url: string) => {
    const [, room, id] = url.match(/\/rooms\/(\d+)\/favorites\/(\d+)$/)!;
    const item = work(id);
    roomFavorites(room!).set(id!, item); writes.push({ url, favorite: true });
    return { data: { item } };
  });
  t.mock.method(http, 'delete', async (url: string) => {
    const [, room, id] = url.match(/\/rooms\/(\d+)\/favorites\/(\d+)$/)!;
    roomFavorites(room!).delete(id!); writes.push({ url, favorite: false });
    return { data: null };
  });
  t.mock.method(http, 'post', async (url: string, data: { content_ids: string[] }) => {
    const [, room] = url.match(/\/rooms\/(\d+)\/favorites\/remove$/)!;
    for (const id of data.content_ids) {
      roomFavorites(room!).delete(id);
      writes.push({ url, favorite: false });
    }
    return { data: null };
  });
  const { default: Control } = panel ? await import('../src/features/room/components/RoomSourcePanel.vue')
    : await import('../src/features/room/components/JuliangSourceControl.vue');
  const events: unknown[] = [];
  const props = reactive({ active: initial.active ?? true, closeKey: 0, roomId: 1, title: 'Source', sourceType: 'external_url', externalUrl: '', localFileName: '',
    canApply: true, applying: false, sourceRevision: 0, current: initial.current ?? null as any });
  const renderer = createRenderer<any, any>({ patchProp() {}, insert() {}, remove() {},
    createElement: () => ({}), createText: () => ({}), createComment: () => ({}), setText() {},
    setElementText() {}, parentNode: () => null, nextSibling: () => null });
  const app = renderer.createApp({ setup: () => () => h(Control as any, { ...props,
    onDialogChange: (value: boolean) => events.push(['dialog', value]),
    'onUpdate:sourceType': (value: string) => events.push(['source', value]),
    onSelect: (selection: any, revision: number) => events.push(['select', selection, revision]),
    onApply: () => events.push(['apply']) }) });
  app.use(pinia); app.use(createI18n({ legacy: false, locale: 'en', messages: { en } }));
  app.mount({});
  const state = (app as any)._instance.subTree.component.setupState;
  t.after(() => app.unmount());
  return { state, calls, props, events, fetch, http, app, saved, writes };
}

test('resource tab opens locally, remains selected on reopen and never emits a room source change', async t => {
  const { state, events, props } = await fixture(t, true);
  assert.equal(state.sourceTypeOptions[0].value, 'resources');
  state.selectSourceTab('resources');
  assert.equal(state.activeSourceTab, 'resources');
  props.active = false; await flush(); props.active = true; await flush();
  assert.equal(state.activeSourceTab, 'resources');
  assert.deepEqual(events, []);
  state.selectSourceTab('external_url');
  assert.deepEqual(events, [['source', 'external_url']]);
});

test('queries are lazy and choosing a line emits only trusted selection identity without starting local playback', async t => {
  const { state, calls, events, props } = await fixture(t);
  assert.equal(calls.length, 0);
  state.openSearch(); await flush();
  assert.equal(calls[0]!.url, '/resources/juliang/categories');
  assert.equal(state.results, null);
  await state.search();
  const searchCall = calls.find(call => call.url.endsWith('/search'))!;
  assert.equal(searchCall.url, '/resources/juliang/search');
  assert.deepEqual(searchCall.options.params, { q: '', category: '0', page: 1 });
  await state.selectWork('629702767971139589');
  assert.equal(state.episode.label, 'Season 1 Episode 1');
  assert.equal(state.lines.length, 2);
  assert.equal(state.lineVersion, version);
  assert.deepEqual(events, [['dialog', true]]);
  state.chooseLine(state.lines[1]);
  assert.equal(state.mode, 'episodes');
  assert.deepEqual(events[1], ['select', { content_id: '629702767971139589', episode_key: 'a'.repeat(64), line_key: 'two', version }, 0]);
  props.active = false; await flush();
  assert.equal(state.mode, null);
  assert.equal(state.work.id, '629702767971139589');
  assert.deepEqual(events.map((item: any) => item[0]), ['dialog', 'select', 'dialog']);
});

test('late work and episode responses cannot replace a newer selection', async t => {
  const { state, http } = await fixture(t);
  const waits: Array<{ resolve: (data: any) => void; options: any }> = [];
  t.mock.method(http, 'get', (_url: string, options: any) => new Promise(resolve => {
    waits.push({ resolve: data => resolve({ data }), options });
  }));
  const oldWork = state.selectWork('1');
  const newWork = state.selectWork('2');
  waits[1]!.resolve(work('2')); await flush();
  waits[2]!.resolve({ lines: [line('new')] }); await newWork;
  waits[0]!.resolve(work('1')); await oldWork;
  assert.equal(state.work.id, '2');
  const one = state.selectEpisode('a'.repeat(64));
  const two = state.selectEpisode('b'.repeat(64));
  assert.equal(waits[3]!.options.signal.aborted, true);
  waits[4]!.resolve({ lines: [line('second-season')] }); await two;
  waits[3]!.resolve({ lines: [line('stale')] }); await one;
  assert.equal(state.episode.label, 'Season 2 Episode 1');
  assert.equal(state.lines[0].key, 'second-season');
});

test('closing cancels outstanding requests; reopening does not repeat a completed search', async t => {
  const { state, calls, props, http } = await fixture(t);
  state.openSearch(); await flush();
  await state.search();
  state.close(); state.openSearch(); await flush();
  assert.equal(calls.filter(call => call.url.endsWith('/search')).length, 1);
  let finish!: (value: any) => void;
  let signal!: AbortSignal;
  t.mock.method(http, 'get', (_url: string, options: any) => new Promise(resolve => {
    finish = resolve; signal = options.signal;
  }));
  const selecting = state.selectWork('1');
  props.closeKey++; await flush();
  assert.equal(signal.aborted, true);
  finish({ data: work('1') }); await selecting;
  assert.equal(state.work, null);
  assert.equal(state.mode, null);
});

test('category picker preserves hierarchy and hides the AI branch while all-category results stay unfiltered', async t => {
  const { state, http } = await fixture(t);
  state.openSearch(); await flush();
  assert.deepEqual(state.categoryOptions, [
    { value: '0', label: 'All categories' }, { value: '3', label: '动漫' },
  ]);
  state.primaryCategory = '3';
  assert.deepEqual(state.subcategoryOptions, [{ value: '0', label: 'All' }, { value: '302', label: '日本动漫' }]);
  state.primaryCategory = '0';
  t.mock.method(http, 'get', async () => ({ data: { page: 1, page_count: 1, total: 1, categories,
    items: [{ ...work(), category: 'AI漫剧' }] } }));
  await state.search();
  assert.equal(state.results.items[0].category, 'AI漫剧');
  assert.equal(state.results.total, 1);
  assert.equal(state.categoryOptions.some((item: any) => item.value === '7' || item.value === '701'), false);
});

test('linked category selection searches the parent or selected child and resets the child when the parent changes', async t => {
  const { state, calls } = await fixture(t);
  state.openSearch(); await flush();
  state.primaryCategory = '3';
  await state.search();
  assert.equal(calls.at(-1)!.options.params.category, '3');
  state.category = '302';
  await state.search();
  assert.equal(calls.at(-1)!.options.params.category, '302');
  state.primaryCategory = '0';
  assert.equal(state.category, '0');
  assert.deepEqual(state.subcategories, []);
  await state.search();
  assert.equal(calls.at(-1)!.options.params.category, '0');
  assert.equal('hours' in calls.at(-1)!.options.params, false);
});

test('room favorites survive panel reopen and loading a favorite opens episodes without autoplay or room broadcast', async t => {
  const { state, props, writes, events } = await fixture(t);
  state.openSearch(); await flush();
  const item = work();
  await state.toggleFavorite(item);
  assert.equal(state.favoriteSet.has(item.id), true);
  assert.deepEqual(writes, [{ url: `/resources/juliang/rooms/1/favorites/${item.id}`, favorite: true }]);
  state.close(); props.active = false; await flush(); props.active = true; await flush();
  state.openFavorites(); await flush();
  assert.equal(state.favorites.items[0].id, item.id);
  await state.selectWork(item.id);
  assert.equal(state.mode, 'episodes');
  assert.equal(state.work.id, item.id);
  assert.equal(events.some((entry: any) => entry[0] === 'select'), false);
  assert.equal(events.some((entry: any) => entry[0] === 'apply' || entry[0] === 'source'), false);
  await state.toggleFavorite(item);
  assert.equal(state.favoriteSet.has(item.id), false);
  state.openFavorites(); await flush();
  assert.equal(state.favorites.total, 0);
});

test('late favorites from another room cannot leak into the current room', async t => {
  const { state, props, http } = await fixture(t);
  const waits: Array<(data: any) => void> = [];
  t.mock.method(http, 'get', () => new Promise(resolve => waits.push(data => resolve({ data }))));
  state.openFavorites();
  props.roomId = 2; await flush();
  state.openFavorites();
  waits[0]!({ ids: ['1'], items: [work('1')], total: 1, page: 1, page_count: 1 }); await flush();
  assert.equal(state.favoriteSet.has('1'), false);
  waits[1]!({ ids: ['2'], items: [work('2')], total: 1, page: 1, page_count: 1 }); await flush();
  assert.deepEqual([...state.favoriteSet], ['2']);
});

test('a stale list cannot undo a successful star change and failed writes keep the previous state', async t => {
  const { state, http } = await fixture(t);
  state.openFavorites(); await flush();
  let finish!: (data: any) => void;
  t.mock.method(http, 'get', () => new Promise(resolve => { finish = data => resolve({ data }); }));
  const listing = state.loadFavorites();
  state.mode = 'search';
  await state.toggleFavorite(work('1'));
  finish({ ids: [], items: [], total: 0, page: 1, page_count: 0 }); await listing;
  assert.equal(state.favoriteSet.has('1'), true);
  t.mock.method(http, 'delete', async () => { throw new Error('offline'); });
  await state.toggleFavorite(work('1'));
  assert.equal(state.favoriteSet.has('1'), true);
  assert.equal(state.favoriteBusy, '');
});

test('unfavoriting in the folder keeps the row, can be undone locally, and commits only on close', async t => {
  const { state, writes } = await fixture(t);
  state.openSearch(); await flush();
  const item = work('1');
  await state.toggleFavorite(item);
  state.close(); state.openFavorites(); await flush();
  const initialWrites = writes.length;
  await state.toggleFavorite(item);
  assert.equal(state.favoriteSet.has('1'), false);
  assert.equal(state.favorites.items[0].id, '1');
  assert.equal(writes.length, initialWrites);
  await state.loadFavorites();
  assert.equal(state.favoriteSet.has('1'), false);
  await state.toggleFavorite(item);
  assert.equal(state.favoriteSet.has('1'), true);
  assert.equal(writes.length, initialWrites);
  state.close(); await state.commitFavoriteRemovals();
  assert.equal(writes.length, initialWrites);
  state.openFavorites(); await flush();
  await state.toggleFavorite(item);
  state.close(); await state.commitFavoriteRemovals();
  assert.equal(writes.length, initialWrites + 1);
  assert.equal(writes.at(-1)!.url, '/resources/juliang/rooms/1/favorites/remove');
  state.openFavorites(); await flush();
  assert.equal(state.favorites.total, 0);
});

test('reopening a folder waits for its removal batch and failed saves restore the star', async t => {
  const { state, http } = await fixture(t);
  state.openSearch(); await flush();
  await state.toggleFavorite(work('1'));
  state.openFavorites(); await flush();
  await state.toggleFavorite(work('1'));
  let reject!: (error: Error) => void;
  t.mock.method(http, 'post', () => new Promise((_resolve, fail) => { reject = fail; }));
  state.close();
  state.openFavorites();
  assert.equal(state.favorites, null); // Do not flash the stale row while saving.
  reject(new Error('offline'));
  await state.commitFavoriteRemovals(); await flush();
  assert.equal(state.favoriteSet.has('1'), true);
  assert.equal(state.favorites.items[0].id, '1');
  assert.equal(state.savingFavoriteRemovals, false);
});

test('closing on a room change saves pending removals to the previous room only', async t => {
  const { state, props, writes } = await fixture(t);
  state.openSearch(); await flush();
  await state.toggleFavorite(work('1'));
  state.openFavorites(); await flush();
  await state.toggleFavorite(work('1'));
  props.roomId = 2; await flush();
  assert.equal(writes.at(-1)!.url, '/resources/juliang/rooms/1/favorites/remove');
  state.openFavorites(); await flush();
  assert.deepEqual([...state.favoriteSet], []);
  assert.equal(state.favorites.total, 0);
});

test('favorite history restores the episode and explicit episode clicks prefer the same stable line identity', async t => {
  const { state, props, events, http } = await fixture(t);
  const history = { episode_key: 'b'.repeat(64), episode_title: 'Season 2 Episode 1', line_key: 'previous-index',
    line_label: 'two', line_source_id: 'two' };
  const metadata = { ...work(), last_playback: history };
  t.mock.method(http, 'get', async (url: string) => ({ data: url.endsWith('/playback')
    ? { lines: [line('one'), { ...line('two'), key: 'new-index' }], version } : metadata }));
  props.sourceRevision = 7;
  await flush();
  await state.selectWork(metadata.id);
  assert.equal(state.episodeKey, history.episode_key);
  assert.equal(state.lastWatchedEpisodeKey, history.episode_key);
  assert.equal(events.some((entry: any) => entry[0] === 'select'), false);
  await state.selectEpisode('a'.repeat(64), false, true);
  const selected = events.find((entry: any) => entry[0] === 'select') as any;
  assert.equal(selected[1].line_key, 'new-index');
  assert.equal(selected[1].episode_key, 'a'.repeat(64));
  assert.equal(selected[2], 7);
  assert.equal('url' in selected[1], false);
});

test('refreshing candidates never emits a selection and a missing preferred line is not silently replaced', async t => {
  const { state, props, events, http } = await fixture(t);
  await state.selectWork(work().id);
  props.current = { content_id: work().id, episode_key: 'a'.repeat(64), line_key: '0', line_source_id: 'missing', version };
  props.sourceRevision = 3;
  await flush();
  await state.selectEpisode('b'.repeat(64), false, true);
  await state.selectEpisode('b'.repeat(64), true);
  assert.equal(events.some((entry: any) => entry[0] === 'select'), false);
  props.canApply = false;
  await flush();
  state.chooseLine(state.lines[0]);
  assert.equal(events.some((entry: any) => entry[0] === 'select'), false);
  props.canApply = true; props.applying = true; await flush();
  state.chooseLine(state.lines[0]);
  assert.equal(events.some((entry: any) => entry[0] === 'select'), false);
  props.applying = false; await flush();
  state.chooseLine(state.lines[0]);
  assert.equal((events.find((entry: any) => entry[0] === 'select') as any)[2], 0); // Revision is captured when opening, not silently updated.
});

test('reentering restores the pinned room episode without applying or loading a separate preview player', async t => {
  const { state, props, events } = await fixture(t);
  props.current = { content_id: work().id, episode_key: 'b'.repeat(64), line_key: 'two', version, episode_title: 'Season 2 Episode 1' };
  props.sourceRevision = 9;
  await flush();
  assert.equal(state.work.id, work().id);
  assert.equal(state.episodeKey, 'b'.repeat(64));
  assert.equal(state.mode, null);
  assert.equal(events.some((entry: any) => entry[0] === 'select'), false);
  await state.openEpisodes(); await flush();
  state.chooseLine(state.lines[0]);
  assert.equal((events.find((entry: any) => entry[0] === 'select') as any)[2], 9);
});

test('a snapshot present on mount restores its favorite star and allows toggling without opening the folder', async t => {
  const item = work();
  const current = { content_id: item.id, episode_key: 'a'.repeat(64), line_key: 'one', version };
  const { state, calls, writes } = await fixture(t, false, { current, favorite: item });
  await flush();
  assert.equal(state.work.id, item.id);
  assert.equal(state.mode, null);
  assert.equal(state.favoritesReady, true);
  assert.equal(state.favoriteLocked, false);
  assert.equal(state.favoriteSet.has(item.id), true);
  assert.equal(calls.filter(call => call.url.endsWith('/favorites')).length, 1);
  assert.equal(calls.some(call => call.url.endsWith('/search')), false);
  await state.toggleFavorite(item);
  assert.equal(state.favoriteSet.has(item.id), false);
  assert.equal(writes.at(-1)?.favorite, false);
});

test('opening the source panel after a late room snapshot loads favorites automatically', async t => {
  const item = work();
  const { state, props, calls } = await fixture(t, false, { active: false, favorite: item });
  props.current = { content_id: item.id, episode_key: 'b'.repeat(64), line_key: 'two', version };
  await flush();
  assert.equal(calls.length, 0);
  props.active = true;
  await flush();
  assert.equal(state.work.id, item.id);
  assert.equal(state.favoriteSet.has(item.id), true);
  assert.equal(state.favoritesReady, true);
  assert.equal(state.favoriteLocked, false);
  assert.equal(state.mode, null);
});

test('room sync sends identity and revision over WS and preserves normal room playback command flow', async t => {
  const { useRoomPlaybackSync } = await import('../src/features/room/composables/useRoomPlaybackSync');
  const { default: wsClient } = await import('../src/infra/realtime/wsClient');
  setActivePinia(createPinia());
  const commands: any[] = [];
  t.mock.method(wsClient, 'command', async (action: string, data: any) => { commands.push({ action, data }); return {}; });
  const role = ref('owner');
  const scope = effectScope(); t.after(() => scope.stop());
  const localCalls: any[] = [];
  const sync = scope.run(() => useRoomPlaybackSync({ roomId: computed(() => 1), currentUserRole: role,
    roomSettings: ref({ active_sync_permission: 'owner_only' }), routeRequiresSyncGate: () => false,
    bilibiliMedia: ref(null), t: key => key, te: () => false,
    realtime: { roomVideoSource: ref(null), roomPlayback: ref(null), isRealtimeActive: ref(true), realtimeStatus: ref('active') },
    playback: { playbackIsPlaying: ref(false), playbackCurrentTime: ref(0), playbackDuration: ref(0),
      playbackSourceType: ref('external_url'), playbackSourceUrl: ref(''), playbackSourceFile: ref(null), playbackSourceFileHash: ref(''),
      applyLocalPlaybackSource: (value: any) => localCalls.push(value), applyRealtimeVideoSource() {}, applyRealtimePlaybackState: async () => {},
      toggleLocalPlayback() {}, handleLocalPlaybackProgressChange() {} },
  } as any))!;
  const selection = { content_id: work().id, episode_key: 'a'.repeat(64), line_key: 'one', version, title: 'Untrusted label' };
  await sync.handleApplyPlaybackSource({ sourceType: 'juliang', juliang: selection, expectedSourceRevision: 4,
    externalUrl: 'https://ignored.example/video.m3u8', localFile: null });
  assert.equal(commands[0].action, 'room_video_source_set');
  assert.equal(commands[0].data.expected_source_revision, 4);
  assert.equal(commands[0].data.source_type, 'juliang');
  assert.equal('external_url' in commands[0].data, false);
  assert.equal('title' in commands[0].data, false);
  assert.equal(sync.sourcePanelCloseKey.value, 1);
  assert.deepEqual(localCalls, []);
  role.value = 'member';
  await sync.handleApplyPlaybackSource({ sourceType: 'juliang', juliang: selection, externalUrl: '', localFile: null });
  assert.equal(commands.length, 1);
});

test('line tests are client-local and closing cancels both workers and skips queued lines', async t => {
  const { state, events } = await fixture(t);
  await state.selectWork(work().id);
  state.lines = ['one', 'two', 'three', 'four'].map(line);
  const signals: AbortSignal[] = [];
  t.mock.method(globalThis, 'fetch', (_url: string, options: RequestInit) => new Promise((_resolve, reject) => {
    const signal = options.signal!; signals.push(signal);
    signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
  }));
  const pending = state.testLineSpeeds(); await flush();
  assert.equal(signals.length, 2);
  assert.equal(state.speedTesting, true);
  assert.equal(state.speedResults.three.status, 'pending');
  state.close(); await pending;
  assert.equal(signals.length, 2);
  assert.equal(signals.every(signal => signal.aborted), true);
  assert.equal(state.speedTesting, false);
  assert.deepEqual(state.speedResults, {});
  assert.equal(events.some((event: any) => event[0] === 'select'), false);
});

test('completed line metrics are shown per button and cleared when changing episode', async t => {
  const { state, events } = await fixture(t);
  await state.selectWork(work().id);
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(options.credentials, 'omit');
    return url.includes('.m3u8') ? new Response('#EXTM3U\n#EXTINF:6,\nsegment.ts\n') : new Response(new Uint8Array(65536));
  });
  await state.testLineSpeeds();
  assert.equal(state.speedResults.one.status, 'done');
  assert.equal(state.speedResults.two.status, 'done');
  assert.match(state.lineSpeedText('one'), /MB\/s/);
  assert.equal(events.some((event: any) => event[0] === 'select'), false);
  await state.selectEpisode('b'.repeat(64));
  assert.deepEqual(state.speedResults, {});
});
