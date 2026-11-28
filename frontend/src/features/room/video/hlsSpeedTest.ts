/** Small client-side HLS samples. No room player, credentials, proxy, or WS. */
export type HlsSpeedResult =
  | { status: 'done'; bytes: number; megabytesPerSecond: number; latencyMs: number }
  | { status: 'timeout' | 'error' };

const SAMPLE_BYTES = 512 * 1024;
const MANIFEST_BYTES = 128 * 1024;
const TIMEOUT_MS = 8000;

function mediaUrl(value: string, base?: string) {
  const url = new URL(value, base);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('Unsupported URL');
  return url.href;
}

async function readPrefix(response: Response, limit: number, now: () => number) {
  if (!response.body) throw new Error('Streaming unavailable');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0, firstByteAt: number | null = null, ended = false;
  try {
    while (length < limit) {
      const part = await reader.read();
      if (part.done) { ended = true; break; }
      if (!part.value.length) continue;
      firstByteAt ??= now();
      const chunk = part.value.subarray(0, limit - length);
      chunks.push(chunk); length += chunk.length;
    }
  } finally {
    // Cancelling prevents a server that ignores Range from streaming a whole file.
    if (!ended) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return { bytes, firstByteAt, truncated: !ended };
}

function firstEntry(text: string, base: string, truncated: boolean) {
  if (!/^#EXTM3U(?:\r?\n|$)/.test(text.trimStart())) throw new Error('Invalid HLS manifest');
  const master = /(?:^|\r?\n)#EXT-X-STREAM-INF:/.test(text);
  let variant = false, media = false, range: { length: number; offset: number } | null = null;
  // A bounded prefix may end halfway through a URI. Never request that partial URI.
  const complete = truncated && !text.endsWith('\n') ? text.slice(0, text.lastIndexOf('\n')) : text;
  for (const raw of complete.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('#EXT-X-STREAM-INF:')) variant = true;
    if (line.startsWith('#EXTINF:')) media = true;
    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      const match = /^#EXT-X-BYTERANGE:([0-9]+)@([0-9]+)$/.exec(line);
      if (!match) throw new Error('Unsupported implicit byte range');
      range = { length: Number(match[1]), offset: Number(match[2]) };
      if (!Number.isSafeInteger(range.length) || range.length <= 0 || !Number.isSafeInteger(range.offset)
        || !Number.isSafeInteger(range.offset + range.length)) throw new Error('Invalid byte range');
    }
    if (!line || line.startsWith('#') || (master && !variant)) continue;
    if (!master && !media) throw new Error('Missing media segment metadata');
    return { url: mediaUrl(line, base), master, range };
  }
  throw new Error('No media entry');
}

export async function measureHlsSpeed(url: string, options: {
  signal?: AbortSignal; fetch?: typeof fetch; now?: () => number; timeoutMs?: number;
} = {}): Promise<HlsSpeedResult> {
  const request = new AbortController();
  const fetcher = options.fetch ?? globalThis.fetch;
  const now = options.now ?? (() => performance.now());
  let timedOut = false;
  const cancel = () => request.abort();
  options.signal?.addEventListener('abort', cancel, { once: true });
  if (options.signal?.aborted) cancel();
  const timeout = setTimeout(() => { timedOut = true; request.abort(); }, options.timeoutMs ?? TIMEOUT_MS);
  const get = (target: string, headers?: HeadersInit) => fetcher(target, {
    method: 'GET', mode: 'cors', credentials: 'omit', cache: 'no-store', signal: request.signal, headers,
  });
  try {
    let manifest = mediaUrl(url);
    const visited = new Set<string>();
    let segment: ReturnType<typeof firstEntry> | undefined;
    for (let depth = 0; depth < 4; depth++) {
      if (visited.has(manifest)) throw new Error('Manifest loop');
      visited.add(manifest);
      const response = await get(manifest);
      if (!response.ok) { void response.body?.cancel().catch(() => {}); throw new Error('Manifest request failed'); }
      const prefix = await readPrefix(response, MANIFEST_BYTES, now);
      const entry = firstEntry(new TextDecoder().decode(prefix.bytes), response.url || manifest, prefix.truncated);
      if (!entry.master) { segment = entry; break; }
      manifest = entry.url;
    }
    if (!segment) throw new Error('Too many nested manifests');
    const offset = segment.range?.offset ?? 0;
    const length = Math.min(segment.range?.length ?? SAMPLE_BYTES, SAMPLE_BYTES);
    const startedAt = now();
    let response: Response;
    try { response = await get(segment.url, { Range: `bytes=${offset}-${offset + length - 1}` }); }
    catch (error) {
      if (request.signal.aborted) throw error;
      response = await get(segment.url);
    }
    if ([400, 403, 405, 416].includes(response.status)) {
      void response.body?.cancel().catch(() => {});
      response = await get(segment.url); // Some CDNs reject Range, but allow bounded GET.
    }
    if (!response.ok || (offset > 0 && response.status !== 206) || /text\/html|application\/json/i.test(response.headers.get('content-type') ?? '')) {
      void response.body?.cancel().catch(() => {});
      throw new Error('Segment unavailable');
    }
    const sample = await readPrefix(response, length, now);
    if (!sample.bytes.length || request.signal.aborted) throw new Error('Empty or cancelled sample');
    const beginning = new TextDecoder().decode(sample.bytes.subarray(0, 80)).trimStart();
    if (/^(?:<!doctype\s+html|<html[\s>])/i.test(beginning)) throw new Error('HTML error page');
    return { status: 'done', bytes: sample.bytes.length,
      megabytesPerSecond: sample.bytes.length / (Math.max(1, now() - startedAt) / 1000) / 1_000_000,
      latencyMs: Math.max(0, (sample.firstByteAt ?? now()) - startedAt) };
  } catch (error) {
    if (options.signal?.aborted) throw error;
    return { status: timedOut ? 'timeout' : 'error' };
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener('abort', cancel);
  }
}
