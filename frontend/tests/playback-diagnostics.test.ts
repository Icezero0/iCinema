import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createRenderer, h } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { createI18n } from 'vue-i18n';
import { PlaybackDiagnostics } from '../src/features/room/video/playbackDiagnostics';
import en from '../src/infra/i18n/locales/en';

const environment = { userAgent: 'Safari test device', language: 'en', mediaSource: true, managedMediaSource: true };

test('diagnostics are disabled by default and unrelated events are not retained', () => {
  const disabled = new PlaybackDiagnostics(false);
  assert.equal(disabled.record('sample', {}, { currentTime: 1 }), undefined);
  assert.deepEqual(JSON.parse(disabled.exportText(environment)).records, []);
  const enabled = new PlaybackDiagnostics(true);
  assert.equal(enabled.accepts('video:progress'), false);
});

test('export only contains permitted playback fields and never source URLs or account data', () => {
  const diagnostics = new PlaybackDiagnostics(true);
  diagnostics.record('stateTransition', { reason: 'video:waiting:confirmed', machine: 'mediaHealth', from: 'ready', to: 'stalling',
    errorMessage: 'PRIVATE_COOKIE', url: 'PRIVATE_URL', details: 'https://private.example/token' }, {
    currentTime: 4.4661779, bufferAhead: 295, paused: false, seeking: true, appliedUrl: 'PRIVATE_URL',
    user: 'PRIVATE_ACCOUNT', token: 'PRIVATE_TOKEN', chat: 'PRIVATE_CHAT',
    bufferedRanges: [{ start: 0, end: 4.45, url: 'PRIVATE_URL' }, { start: 4.46, end: 300 }],
    readyEvaluation: { ready: false, reason: 'seeking', bufferAhead: 295, url: 'PRIVATE_URL' },
  });
  const text = diagnostics.exportText(environment), data = JSON.parse(text);
  assert.equal(text.includes('PRIVATE_'), false);
  assert.equal(text.includes('private.example'), false);
  assert.equal(data.records[0].reason, 'video:waiting:confirmed');
  assert.equal(data.records[0].currentTime, 4.4661779);
  assert.deepEqual(data.records[0].ranges, [{ start: 0, end: 4.45 }, { start: 4.46, end: 300 }]);
});

test('device-local recording stays bounded and clear discards prior records', () => {
  const diagnostics = new PlaybackDiagnostics(true, 3);
  for (let index = 0; index < 5; index++) diagnostics.record('sample', {}, { currentTime: index });
  const data = JSON.parse(diagnostics.exportText(environment));
  assert.deepEqual(data.records.map((row: any) => row.currentTime), [2, 3, 4]);
  assert.equal(data.droppedRecords, 2);
  diagnostics.clear();
  const cleared = JSON.parse(diagnostics.exportText(environment));
  assert.equal(cleared.records.length, 0);
  assert.equal(cleared.droppedRecords, 0);
});

test('buffer budget changes and planned removals are exported without copying arbitrary data', () => {
  const diagnostics = new PlaybackDiagnostics(true);
  diagnostics.record('hls:bufferBudgetReduced', { reason: 'forwardBufferLoss', track: 'video',
    previousGoalSeconds: 300, forwardBufferGoalSeconds: 222, lostSeconds: 19.35,
    url: 'PRIVATE_URL', timeRanges: 'PRIVATE_DATA' });
  diagnostics.record('hls:bufferFlushing', { track: 'all', startOffset: 222, endOffset: Infinity, toEnd: true });
  diagnostics.record('hls:error', { details: 'bufferFullError', fatal: false });
  const text = diagnostics.exportText(environment), rows = JSON.parse(text).records;
  assert.equal(text.includes('PRIVATE_'), false);
  assert.equal(rows[0].forwardBufferGoalSeconds, 222);
  assert.equal(rows[0].track, 'video');
  assert.equal(rows[1].startOffset, 222);
  assert.equal(rows[1].toEnd, true);
  assert.equal(rows[2].fatal, false);
});

async function panelFixture(t: TestContext, clipboard: { writeText: (text: string) => Promise<void> } | undefined) {
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const previousWindow = globalThis.window;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { ...environment, clipboard } });
  globalThis.window = { setTimeout, clearTimeout } as any;
  const pinia = createPinia(); setActivePinia(pinia);
  const { useToastsStore } = await import('../src/stores/toasts.store');
  const { default: Panel } = await import('../src/features/room/components/PlaybackDiagnosticsPanel.vue');
  const diagnostics = new PlaybackDiagnostics(true);
  diagnostics.record('video:waiting', {}, { currentTime: 4.46 });
  const renderer = createRenderer<any, any>({ patchProp() {}, insert() {}, remove() {},
    createElement: () => ({}), createText: () => ({}), createComment: () => ({}), setText() {},
    setElementText() {}, parentNode: () => null, nextSibling: () => null });
  const app = renderer.createApp({ render: () => h(Panel, { diagnostics, readMetrics: () => ({ currentTime: 4.46 }) }) });
  app.use(pinia); app.use(createI18n({ legacy: false, locale: 'en', messages: { en } })); app.mount({});
  t.after(() => {
    app.unmount(); globalThis.window = previousWindow;
    if (previousNavigator) Object.defineProperty(globalThis, 'navigator', previousNavigator);
    else Reflect.deleteProperty(globalThis, 'navigator');
  });
  return { state: (app as any)._instance.subTree.component.setupState, diagnostics, toasts: useToastsStore() };
}

test('opening the panel creates a frozen export and copying works without the developer console', async t => {
  let copied = '';
  const { state, diagnostics, toasts } = await panelFixture(t, { writeText: async text => { copied = text; } });
  assert.equal(state.open, false);
  state.openLogs();
  const frozen = state.reportText;
  diagnostics.record('sample', {}, { currentTime: 10 });
  assert.equal(state.reportText, frozen);
  await state.copyLogs();
  assert.equal(copied, frozen);
  assert.equal(toasts.items.at(-1)?.tone, 'success');
});

test('clipboard denial on a mobile browser selects the log for manual copying', async t => {
  const { state, toasts } = await panelFixture(t, undefined);
  let focused = false, selected = false, selectionEnd = 0;
  state.textarea = { focus() { focused = true; }, select() { selected = true; },
    setSelectionRange(_start: number, end: number) { selectionEnd = end; } };
  state.openLogs(); await state.copyLogs();
  assert.equal(focused, true); assert.equal(selected, true);
  assert.equal(selectionEnd, state.reportText.length);
  assert.equal(toasts.items.at(-1)?.tone, 'warning');
  assert.match(toasts.items.at(-1)?.message ?? '', /Touch and hold/);
});
