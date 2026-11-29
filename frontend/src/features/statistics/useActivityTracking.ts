import { onBeforeUnmount, onMounted, watch, type Ref } from 'vue';
import { API_BASE_URL, refreshAccessTokenOnce, sessionGeneration } from '@/infra/auth/session';
import { desktop } from '@/infra/desktop';
import { useAuthStore } from '@/stores/auth.store';
import { ActivityReporter, videoIsPlaying, type ActivityState } from './activityReporter';
import { postActivity } from './activityTransport';

function platform(): ActivityState['platform'] {
  const agent = navigator.userAgent.toLowerCase();
  if (/android/.test(agent)) return 'android';
  if (/iphone|ipad|ipod/.test(agent)) return 'ios';
  if (/windows/.test(agent)) return 'windows';
  if (/macintosh|mac os/.test(agent)) return 'macos';
  if (/linux/.test(agent)) return 'linux';
  return 'other';
}

export function useActivityTracking(roomId: Ref<number | null>) {
  const auth = useAuthStore();
  let reporter: ActivityReporter | null = null;
  let interval = 0, transitionTimer = 0, lastSent = 0, lastActivity = Date.now();
  let mounted = false, version: string | null = null;
  const media = new WeakMap<HTMLVideoElement, { stalled: boolean; position: number }>();
  function snapshot(): ActivityState {
    const video = document.querySelector<HTMLVideoElement>('video.playerVideo');
    const state = video ? media.get(video) : undefined;
    return { visible: document.visibilityState === 'visible',
      activity_age_seconds: Math.min(86400, Math.max(0, Math.floor((Date.now() - lastActivity) / 1000))),
      room_id: roomId.value,
      playing: roomId.value !== null && videoIsPlaying(video, state?.stalled ?? false, video?.dataset.statisticsReady === 'true'),
      client_type: desktop ? 'desktop' : 'web', platform: platform(), app_version: version };
  }
  function changed() {
    if (!reporter || transitionTimer) return;
    transitionTimer = window.setTimeout(() => {
      transitionTimer = 0; lastSent = Date.now(); void reporter?.pulse();
    }, Math.max(0, 5000 - (Date.now() - lastSent)));
  }
  function activity() {
    const wasIdle = Date.now() - lastActivity >= 300000;
    lastActivity = Date.now();
    if (wasIdle) changed();
  }
  function visibility() {
    if (document.visibilityState === 'visible') lastActivity = Date.now();
    changed();
  }
  function mediaEvent(event: Event) {
    if (!(event.target instanceof HTMLVideoElement) || !event.target.matches('.playerVideo')) return;
    const video = event.target;
    let state = media.get(video);
    if (!state) { state = { stalled: false, position: video.currentTime }; media.set(video, state); }
    if (event.type === 'timeupdate') {
      if (!video.paused && !video.seeking && video.currentTime !== state.position && state.stalled) {
        state.stalled = false; changed();
      }
      state.position = video.currentTime;
      return;
    }
    state.stalled = !['playing', 'seeked'].includes(event.type);
    changed();
  }
  const mediaEvents = ['playing', 'pause', 'waiting', 'stalled', 'seeking', 'seeked', 'ended', 'error', 'emptied', 'timeupdate'];
  function stop() {
    window.clearInterval(interval); window.clearTimeout(transitionTimer); transitionTimer = 0;
    void reporter?.pulse(true); reporter = null;
  }
  function start() {
    stop();
    if (!mounted || !auth.isLoggedIn || !auth.me) return;
    const userId = auth.me.id;
    const generation = sessionGeneration();
    const identityCurrent = () => auth.me?.id === userId && sessionGeneration() === generation;
    let lastToken = auth.accessToken;
    lastActivity = Date.now();
    reporter = new ActivityReporter(snapshot, async payload => {
      if (identityCurrent()) lastToken = localStorage.getItem('access_token') || auth.accessToken || lastToken;
      if (!lastToken) throw Error('No session');
      const result = await postActivity(payload, { url: `${API_BASE_URL}/statistics/pulse`, token: lastToken,
        identityCurrent, refresh: refreshAccessTokenOnce });
      if (identityCurrent()) lastToken = localStorage.getItem('access_token') || lastToken;
      return result;
    });
    lastSent = Date.now(); void reporter.pulse();
    interval = window.setInterval(() => { lastSent = Date.now(); void reporter?.pulse(); }, 30000);
  }
  function pageHide(event: PageTransitionEvent) { if (!event.persisted) stop(); }
  onMounted(() => {
    mounted = true;
    for (const event of ['pointerdown', 'pointermove', 'keydown', 'scroll']) document.addEventListener(event, activity, { passive: true, capture: true });
    for (const event of mediaEvents) document.addEventListener(event, mediaEvent, true);
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', pageHide);
    start();
    void desktop?.getInfo().then(info => {
      version = /^[A-Za-z0-9.+-]{1,32}$/.test(info.version) ? info.version : null;
      changed();
    }).catch(() => {});
  });
  watch(() => [auth.isLoggedIn, auth.me?.id] as const, start);
  watch(roomId, () => { lastActivity = Date.now(); changed(); });
  onBeforeUnmount(() => {
    mounted = false; stop();
    for (const event of ['pointerdown', 'pointermove', 'keydown', 'scroll']) document.removeEventListener(event, activity, true);
    for (const event of mediaEvents) document.removeEventListener(event, mediaEvent, true);
    document.removeEventListener('visibilitychange', visibility);
    window.removeEventListener('pagehide', pageHide);
  });
  return { changed };
}
