import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ActivityReporter, videoIsPlaying, type ActivityState, type ActivityPayload } from '../src/features/statistics/activityReporter';
import { formatStatisticsDuration } from '../src/features/statistics/formatDuration';
import { postActivity } from '../src/features/statistics/activityTransport';

const initial: ActivityState = { visible: true, activity_age_seconds: 0, room_id: 1, playing: true,
  client_type: 'web', platform: 'windows', app_version: null };
const accepted = { accepted: true, enabled: true, reset_session: false };

test('analytics reports share only bounded state fields, increment sequence and recover silently after network failure', async () => {
  const calls: ActivityPayload[] = [];
  let fails = true;
  const reporter = new ActivityReporter(() => initial, async payload => {
    calls.push(payload); if (fails) throw Error('network down'); return accepted;
  }, () => 'session');
  await reporter.pulse(); fails = false; await reporter.pulse();
  assert.deepEqual(calls.map(call => call.sequence), [1, 2]);
  assert.equal(calls[0]!.session_id, calls[1]!.session_id);
  assert.equal('url' in calls[0]!, false);
  assert.equal('user_id' in calls[0]!, false);
  assert.equal('position' in calls[0]!, false);
});

test('pending transitions coalesce to the latest state and a disabled collector stops network reports', async () => {
  let state = initial;
  let finish!: (result: typeof accepted) => void;
  const calls: ActivityPayload[] = [];
  const reporter = new ActivityReporter(() => state, payload => {
    calls.push(payload);
    if (calls.length === 1) return new Promise(resolve => { finish = resolve; });
    return Promise.resolve({ ...accepted, enabled: false });
  }, () => 'session');
  const first = reporter.pulse();
  state = { ...initial, playing: false };
  await reporter.pulse(); await reporter.pulse();
  assert.equal(calls.length, 1);
  finish(accepted); await first;
  await reporter.pulse();
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.playing, false);
});

test('a timed-out server session gets a fresh identifier and closing the page is final', async () => {
  const calls: ActivityPayload[] = [];
  let id = 0;
  const reporter = new ActivityReporter(() => initial, async payload => {
    calls.push(payload);
    return { ...accepted, reset_session: calls.length === 1 };
  }, () => `session-${++id}`);
  await reporter.pulse();
  assert.equal(calls[0]!.session_id, 'session-1');
  assert.equal(calls[1]!.session_id, 'session-2');
  assert.equal(calls[1]!.sequence, 1);
  await reporter.pulse(true);
  const count = calls.length;
  await reporter.pulse();
  assert.equal(calls.length, count);
  assert.equal(calls.at(-1)!.closed, true);
});

test('playback samples exclude paused, ended, seeking, stalled and unhealthy media', () => {
  const video = { paused: false, ended: false, seeking: false, readyState: 4 };
  assert.equal(videoIsPlaying(video, false, true), true);
  for (const changed of [{ paused: true }, { ended: true }, { seeking: true }, { readyState: 2 }]) {
    assert.equal(videoIsPlaying({ ...video, ...changed }, false, true), false);
  }
  assert.equal(videoIsPlaying(video, true, true), false);
  assert.equal(videoIsPlaying(video, false, false), false);
  assert.equal(videoIsPlaying(null, false, true), false);
  assert.equal(formatStatisticsDuration(3661), '01:01:01');
  assert.equal(formatStatisticsDuration(Number.NaN), '00:00:00');
});

test('expired analytics tokens refresh once and account switching prevents a retry with the previous identity', async () => {
  const payload = { ...initial, session_id: 'session', sequence: 1, closed: false };
  const calls: RequestInit[] = [];
  const fetcher = (async (_url: any, init: RequestInit) => {
    calls.push(init);
    return calls.length === 1 ? new Response('', { status: 401 }) : new Response(JSON.stringify(accepted));
  }) as typeof fetch;
  await postActivity(payload, { url: 'https://site.test/statistics/pulse', token: 'old', identityCurrent: () => true,
    refresh: async () => 'new', fetcher });
  assert.equal(new Headers(calls[0]!.headers).get('Authorization'), 'Bearer old');
  assert.equal(new Headers(calls[1]!.headers).get('Authorization'), 'Bearer new');
  assert.equal(calls[1]!.credentials, 'omit');
  let sameUser = true, retries = 0;
  await assert.rejects(postActivity(payload, { url: 'https://site.test/statistics/pulse', token: 'old',
    identityCurrent: () => sameUser, refresh: async () => { sameUser = false; return 'new'; },
    fetcher: (async () => { retries++; return new Response('', { status: 401 }); }) as typeof fetch,
  }), /Session changed/);
  assert.equal(retries, 1);
});
