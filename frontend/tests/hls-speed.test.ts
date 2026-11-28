import assert from 'node:assert/strict';
import { test } from 'node:test';
import { measureHlsSpeed } from '../src/features/room/video/hlsSpeedTest';

const playlist = '#EXTM3U\n#EXTINF:6,\nsegment.ts?sign=a%2Fb\n';
function manifest(text = playlist, url = '') {
  const response = new Response(text);
  if (url) Object.defineProperty(response, 'url', { value: url });
  return response;
}
function largeSegment(status = 200) {
  let pulls = 0, cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) { pulls++; controller.enqueue(new Uint8Array(128 * 1024).fill(0x47)); },
    cancel() { cancelled = true; },
  });
  return { response: new Response(body, { status, headers: { 'content-type': 'video/mp2t' } }),
    pulls: () => pulls, cancelled: () => cancelled };
}

test('speed test follows redirected master-relative URLs and reads only a bounded segment sample', async () => {
  const calls: Array<{ url: string; options: RequestInit }> = [];
  const sample = largeSegment();
  const fetcher = async (url: string, options: RequestInit) => {
    calls.push({ url, options });
    if (calls.length === 1) return manifest('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\nlevel/index.m3u8?token=x\n', 'https://cdn.example/redirect/master.m3u8');
    if (calls.length === 2) return manifest('#EXTM3U\n#EXTINF:6,\n../segment.ts?sign=a%2Fb\n');
    return sample.response;
  };
  const result = await measureHlsSpeed('https://origin.example/master.m3u8', { fetch: fetcher as any });
  assert.equal(result.status, 'done');
  if (result.status === 'done') { assert.equal(result.bytes, 512 * 1024); assert.ok(result.megabytesPerSecond > 0); }
  assert.equal(calls[1]!.url, 'https://cdn.example/redirect/level/index.m3u8?token=x');
  assert.equal(calls[2]!.url, 'https://cdn.example/redirect/segment.ts?sign=a%2Fb');
  assert.equal(new Headers(calls[2]!.options.headers).get('Range'), 'bytes=0-524287');
  assert.equal(sample.cancelled(), true);
  assert.ok(sample.pulls() <= 6);
  for (const call of calls) { assert.equal(call.options.cache, 'no-store'); assert.equal(call.options.credentials, 'omit'); }
});

test('a CDN rejecting Range can use a bounded GET without downloading the whole file', async () => {
  const sample = largeSegment();
  const calls: RequestInit[] = [];
  const result = await measureHlsSpeed('https://cdn.example/list.m3u8', { fetch: (async (_url: string, options: RequestInit) => {
    calls.push(options);
    if (calls.length === 1) return manifest();
    if (calls.length === 2) return new Response('', { status: 416 });
    return sample.response;
  }) as any });
  assert.equal(result.status, 'done');
  assert.equal(new Headers(calls[2]!.headers).has('Range'), false);
  assert.equal(sample.cancelled(), true);
});

test('explicit HLS byte ranges sample the requested fragment offset and length', async () => {
  let calls = 0;
  const result = await measureHlsSpeed('https://cdn.example/list.m3u8', { fetch: (async (_url: string, options: RequestInit) => {
    if (++calls === 1) return manifest('#EXTM3U\n#EXTINF:6,\n#EXT-X-BYTERANGE:2048@1024\nwhole.mp4\n');
    assert.equal(new Headers(options.headers).get('Range'), 'bytes=1024-3071');
    return new Response(new Uint8Array(2048), { status: 206 });
  }) as any });
  assert.equal(result.status, 'done');
  if (result.status === 'done') assert.equal(result.bytes, 2048);
});

test('an HTTP 200 HTML error page is never reported as fast media', async () => {
  let calls = 0;
  const result = await measureHlsSpeed('https://cdn.example/list.m3u8', { fetch: (async () => ++calls === 1
    ? manifest() : new Response('<!doctype html><title>Error</title>', { headers: { 'content-type': 'application/octet-stream' } })) as any });
  assert.equal(result.status, 'error');
});

test('malformed manifests, unsupported schemes and implicit first byte ranges stop before segment requests', async () => {
  for (const text of ['not HLS', '#EXTM3Ugarbage\n#EXTINF:6,\nsegment.ts\n',
    '#EXTM3U\n#EXTINF:6,\nfile:///private.ts\n', '#EXTM3U\n#EXTINF:6,\n#EXT-X-BYTERANGE:100\na.mp4\n']) {
    let calls = 0;
    const result = await measureHlsSpeed('https://cdn.example/list.m3u8', { fetch: (async () => { calls++; return manifest(text); }) as any });
    assert.equal(result.status, 'error'); assert.equal(calls, 1);
  }
});

test('manifest loops have a bounded request count', async () => {
  let calls = 0;
  const result = await measureHlsSpeed('https://cdn.example/list.m3u8', { fetch: (async () => {
    calls++; return manifest('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100\nlist.m3u8\n');
  }) as any });
  assert.equal(result.status, 'error'); assert.equal(calls, 1);
});

test('timeouts abort the actual network request and report timeout instead of playable speed', async () => {
  let signal!: AbortSignal;
  const result = await measureHlsSpeed('https://cdn.example/list.m3u8', { timeoutMs: 20,
    fetch: ((_url: string, options: RequestInit) => new Promise((_resolve, reject) => {
      signal = options.signal!;
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    })) as any });
  assert.equal(result.status, 'timeout'); assert.equal(signal.aborted, true);
});

test('closing the caller cancels in-flight work rather than writing an error result', async () => {
  const controller = new AbortController();
  const result = measureHlsSpeed('https://cdn.example/list.m3u8', { signal: controller.signal,
    fetch: ((_url: string, options: RequestInit) => new Promise((_resolve, reject) => {
      options.signal!.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
    })) as any });
  controller.abort();
  await assert.rejects(result, /cancelled/);
});
