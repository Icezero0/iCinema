import type { ActivityPayload } from './activityReporter';

/** Refresh expired access tokens without invoking the business client's logout interceptor. */
export async function postActivity(payload: ActivityPayload, options: {
  url: string; token: string; identityCurrent: () => boolean;
  refresh: () => Promise<string>; fetcher?: typeof fetch;
}) {
  if (!payload.closed && !options.identityCurrent()) throw Error('Session changed');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  const fetcher = options.fetcher ?? fetch;
  const request = (token: string) => fetcher(options.url, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload), credentials: 'omit', cache: 'no-store', keepalive: payload.closed, signal: controller.signal,
  });
  try {
    let response = await request(options.token);
    if (response.status === 401 && !payload.closed && options.identityCurrent()) {
      const token = await options.refresh();
      if (!options.identityCurrent()) throw Error('Session changed');
      response = await request(token);
    }
    if (!response.ok) throw Error('Statistics unavailable');
    const data = await response.json();
    if (typeof data.enabled !== 'boolean' || typeof data.accepted !== 'boolean' || typeof data.reset_session !== 'boolean') throw Error('Invalid statistics response');
    return data as { enabled: boolean; accepted: boolean; reset_session: boolean };
  } finally { clearTimeout(timeout); }
}
