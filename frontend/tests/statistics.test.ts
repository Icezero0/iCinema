import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createRenderer, h, nextTick, reactive } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { createI18n } from 'vue-i18n';
import en from '../src/infra/i18n/locales/en';
import { earliestUsageDate, shiftUsagePeriod, usagePeriodBounds, usagePeriodLabel } from '../src/features/statistics/usagePeriods';
import type { StatisticsPeriod } from '../src/infra/api/statistics.api';

const stored = new Map<string, string>();
globalThis.localStorage = { getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => stored.set(key, value), removeItem: (key: string) => stored.delete(key) } as Storage;
const browserEvents = new EventTarget();
globalThis.window = { setTimeout, clearTimeout, addEventListener: browserEvents.addEventListener.bind(browserEvents),
  location: { origin: 'http://localhost:5173', hostname: 'localhost', host: 'localhost:5173', protocol: 'http:', port: '5173' } } as any;
const flush = async () => { await nextTick(); await setImmediate(); await nextTick(); };
const summary = { users_total: 42, users_new_24h: 3, rooms_total: 8, room_memberships_total: 14, generated_at: '2026-11-29T00:00:00Z' };
const listing = (page = 1, name = 'Sample') => ({ page, page_size: 20, total: 42, total_pages: 3,
  items: [{ id: page, username: name, site_role: 'user', created_at: '2026-11-28T00:00:00Z', owned_room_count: 2, joined_room_count: 3 }] });
const usageProfile = (id: number, period: StatisticsPeriod = 'month', anchor = '2026-11-29') => {
  const { start, end } = usagePeriodBounds(anchor, period);
  return { user: { ...listing().items[0], id }, active_days: 1, window_days: 30, period, anchor,
    range_start: start.toISOString(), range_end: end.toISOString(), generated_at: '2026-11-29T12:00:00Z',
    available_from: '2025-11-29T00:00:00Z', clients_since: '2026-10-30T12:00:00Z',
    online_seconds: 60, active_seconds: 60, room_seconds: 30, playing_seconds: 20,
    points: [{ start_at: start.toISOString(), end_at: end.toISOString(), available: true, active_seconds: 60, playing_seconds: 20 }], clients: [] };
};
const ipListing = (page = 1) => ({ page, page_size: 10, total: 11, total_pages: 2,
  items: [{ ip: page === 1 ? '2001:db8::1' : '192.0.2.2', first_seen_at: '2026-11-01T00:00:00Z', last_seen_at: '2026-11-29T12:00:00Z' }] });

async function fixture(t: TestContext, allowed = true, dialog = false) {
  const pinia = createPinia(); setActivePinia(pinia);
  const { useAuthStore } = await import('../src/stores/auth.store');
  const { useToastsStore } = await import('../src/stores/toasts.store');
  const auth = useAuthStore();
  auth.setMe({ id: 1, username: 'Admin', email: 'a@example.test', auto_accept: false, avatar_url: null,
    site_role: allowed ? 'admin' : 'user', site_permissions: allowed ? ['view_statistics'] : [] });
  const { http } = await import('../src/infra/http/client');
  const calls: Array<{ url: string; options: any }> = [];
  t.mock.method(http, 'get', async (url: string, options: any) => {
    calls.push({ url, options });
    return { data: url.endsWith('/overview') ? summary : url.endsWith('/ips') ? ipListing(options.params.page)
      : /\/users\/\d+$/.test(url) ? usageProfile(Number(url.split('/').pop()), options.params.period, options.params.anchor) : listing(options.params.page) };
  });
  const { default: Page } = dialog ? await import('../src/features/statistics/StatisticsUserDialog.vue') : await import('../src/pages/statistics/StatisticsPage.vue');
  const props = reactive({ modelValue: true, userId: 2 });
  const renderer = createRenderer<any, any>({ patchProp() {}, insert() {}, remove() {},
    createElement: () => ({}), createText: () => ({}), createComment: () => ({}), setText() {},
    setElementText() {}, parentNode: () => null, nextSibling: () => null });
  const app = renderer.createApp({ render: () => h(Page as any, dialog ? props : {}) });
  app.use(pinia); app.use(createI18n({ legacy: false, locale: 'en', messages: { en } }));
  app.mount({}); t.after(() => app.unmount());
  await flush();
  return { state: (app as any)._instance.subTree.component.setupState, props, calls, auth, http, toasts: useToastsStore() };
}

test('statistics page issues no requests without the dedicated website permission', async t => {
  const { state, calls, auth } = await fixture(t, false);
  state.refresh(); await flush();
  assert.equal(calls.length, 0);
  assert.equal(state.users, null);
  auth.me!.site_role = 'admin'; await flush();
  assert.equal(calls.length, 0); // The permission, not a client-side role label, gates the page.
});

test('admin overview and user pagination load separately and pagination preserves submitted filters', async t => {
  const { state, calls } = await fixture(t);
  assert.equal(state.overview.users_total, 42);
  assert.equal(state.users.page, 1);
  assert.equal(calls.length, 2);
  state.q = 'Alice'; state.role = 'user'; state.sort = 'owned_rooms';
  state.search(); await flush();
  state.q = 'unsent'; state.role = 'admin';
  state.changePage(2); await flush();
  assert.deepEqual(calls.at(-1)!.options.params,
    { q: 'Alice', role: 'user', sort: 'owned_rooms', page: 2, page_size: 20 });
  assert.equal(state.users.page, 2);
});

test('late queries cannot replace newer results and removing permission clears all data and cancels requests', async t => {
  const { state, http, auth } = await fixture(t);
  const waits: Array<{ options: any; resolve: (data: any) => void }> = [];
  t.mock.method(http, 'get', (_url: string, options: any) => new Promise(resolve => waits.push({ options, resolve: data => resolve({ data }) })));
  const first = state.loadUsers(1);
  const second = state.loadUsers(2);
  assert.equal(waits[0]!.options.signal.aborted, true);
  waits[1]!.resolve(listing(2, 'New')); await second;
  waits[0]!.resolve(listing(1, 'Old')); await first;
  assert.equal(state.users.items[0].username, 'New');
  const pending = state.loadUsers(3);
  auth.me = null; await flush();
  assert.equal(waits[2]!.options.signal.aborted, true);
  waits[2]!.resolve(listing(3)); await pending;
  assert.equal(state.users, null);
  assert.equal(state.overview, null);
});

test('failed refresh preserves the last valid results and uses one toast without a persistent page error', async t => {
  const { state, http, toasts } = await fixture(t);
  t.mock.method(http, 'get', async () => { throw new Error('offline'); });
  state.refresh(); await flush();
  assert.equal(state.overview.users_total, 42);
  assert.equal(state.users.total, 42);
  assert.equal(state.loadingUsers, false);
  assert.equal(state.loadingOverview, false);
  assert.equal(toasts.items.length, 1);
  assert.equal(toasts.items[0]!.tone, 'danger');
});

test('user profile cancels pending details and clears private data when permission is removed', async t => {
  const { state, props, auth, http, calls } = await fixture(t, true, true);
  assert.equal(state.profile.user.id, 2);
  assert.equal(calls[0]!.url, '/admin/statistics/users/2');
  let resolve!: (data: any) => void;
  let signal!: AbortSignal;
  t.mock.method(http, 'get', (_url: string, options: any) => new Promise(done => {
    resolve = data => done({ data }); signal = options.signal;
  }));
  props.userId = 3; await flush();
  assert.equal(state.profile, null);
  auth.me!.site_permissions = []; await flush();
  assert.equal(signal.aborted, true);
  resolve(usageProfile(3)); await flush();
  assert.equal(state.profile, null);
  assert.equal(state.open, false);
});

test('usage calendar uses UTC calendar periods, leap months and Monday weeks', () => {
  assert.equal(usagePeriodBounds('2024-02-29', 'month').end.toISOString(), '2024-03-01T00:00:00.000Z');
  assert.equal(shiftUsagePeriod('2024-03-31', 'month', -1), '2024-02-01');
  assert.equal(shiftUsagePeriod('2026-01-01', 'year', -1), '2025-01-01');
  assert.equal(usagePeriodBounds('2026-01-01', 'week').start.toISOString(), '2025-12-29T00:00:00.000Z');
  assert.equal(shiftUsagePeriod('2026-01-01', 'week', 1), '2026-01-05');
  assert.equal(earliestUsageDate('2026-01-05', 'day'), '2025-12-07');
  assert.match(usagePeriodLabel('2024-02-29', 'month', 'en'), /Feb.*2024/);
  assert.match(usagePeriodLabel('2026-01-01', 'week', 'en'), /Dec.*2025.*Jan.*2026/);
});

test('profile period changes request the matching totals and stale responses cannot overwrite a later period', async t => {
  const { state, calls, http } = await fixture(t, true, true);
  state.anchor = '2026-11-29';
  state.setPeriod('day'); await flush();
  assert.deepEqual(calls.at(-1)!.options.params, { period: 'day', anchor: '2026-11-29' });
  assert.equal(state.profile.period, 'day');
  assert.equal(state.canMove(1), false);
  state.movePeriod(-1); await flush();
  assert.equal(calls.at(-1)!.options.params.anchor, '2026-11-28');

  const pending: Array<{ options: any; resolve: (data: any) => void }> = [];
  t.mock.method(http, 'get', (_url: string, options: any) => new Promise(resolve => pending.push({ options, resolve: data => resolve({ data }) })));
  state.setPeriod('week'); await flush();
  state.setPeriod('year'); await flush();
  assert.equal(pending[0]!.options.signal.aborted, true);
  pending[1]!.resolve(usageProfile(2, 'year', '2026-11-28')); await flush();
  pending[0]!.resolve(usageProfile(2, 'week', '2026-11-28')); await flush();
  assert.equal(state.profile.period, 'year');
  assert.equal(state.maxDuration, 60);
});

test('switching an old month to hourly detail clamps to retained history', async t => {
  const { state, calls } = await fixture(t, true, true);
  state.today = '2026-11-29'; state.anchor = '2026-01-01';
  state.setPeriod('day'); await flush();
  assert.equal(calls.at(-1)!.options.params.anchor, '2026-10-31');
  assert.equal(state.canMove(-1), false);
});

test('IP pagination is independent of the chart period and failed pages preserve the last results', async t => {
  const { state, calls, http, toasts } = await fixture(t, true, true);
  assert.equal(state.ips.items[0].ip, '2001:db8::1');
  assert.equal(calls[1]!.url, '/admin/statistics/users/2/ips');
  await state.loadIPs(2);
  assert.deepEqual(calls.at(-1)!.options.params, { page: 2, page_size: 10 });
  assert.equal(state.ips.page, 2);
  state.setPeriod('week'); await flush();
  assert.equal(state.ips.page, 2);
  t.mock.method(http, 'get', async () => { throw Error('offline'); });
  await state.loadIPs(1);
  assert.equal(state.ips.page, 2);
  assert.equal(state.profile.period, 'week');
  assert.equal(state.loadingIPs, false);
  assert.equal(toasts.items.length, 1);
});

test('late IP pages and revoked permissions cannot expose stale private IP records', async t => {
  const { state, http, auth } = await fixture(t, true, true);
  const waits: Array<{ options: any; resolve: (data: any) => void }> = [];
  t.mock.method(http, 'get', (_url: string, options: any) => new Promise(resolve => waits.push({ options, resolve: data => resolve({ data }) })));
  const first = state.loadIPs(1), second = state.loadIPs(2);
  assert.equal(waits[0]!.options.signal.aborted, true);
  waits[1]!.resolve(ipListing(2)); await second;
  waits[0]!.resolve(ipListing(1)); await first;
  assert.equal(state.ips.page, 2);
  const pending = state.loadIPs(1);
  auth.me!.site_permissions = []; await flush();
  assert.equal(waits[2]!.options.signal.aborted, true);
  assert.equal(state.ips, null);
  waits[2]!.resolve(ipListing(1)); await pending;
  assert.equal(state.ips, null);
});
