<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { bilibiliDesktop, type BilibiliLocalMedia } from '@/infra/bilibili-desktop';
import { useAuthStore } from '@/stores/auth.store';
import { useToastsStore } from '@/stores/toasts.store';
import { DanmakuOverlay } from '@/features/room/danmaku/bilibiliRenderer.js';
import { BilibiliDanmakuSession } from '@/features/room/danmaku/bilibiliSession';
import type { BilibiliDanmakuSettings } from '@/features/room/composables/useBilibiliDanmakuSettings';

const props = defineProps<{ media: BilibiliLocalMedia; video: HTMLVideoElement | null; settings: BilibiliDanmakuSettings }>();
const canvas = ref<HTMLCanvasElement | null>(null);
const auth = useAuthStore();
const toasts = useToastsStore();
const { t } = useI18n();
let renderer: DanmakuOverlay | null = null;
let session: BilibiliDanmakuSession | null = null;
let detach = () => {};
function configure() {
  renderer?.configure({ ...props.settings, scale: props.settings.fontScale });
  session?.setEnabled(props.settings.enabled);
}
function stop() { detach(); detach = () => {}; session?.stop(); renderer?.destroy(); session = null; renderer = null; }

watch([canvas, () => props.video], ([element, video]) => {
  stop();
  if (!element || !video || !bilibiliDesktop) return;
  renderer = new DanmakuOverlay(element, video);
  session = new BilibiliDanmakuSession(async (cid, index) => {
    const token = localStorage.getItem('access_token');
    if (!token || !bilibiliDesktop) throw new Error('ICINEMA_AUTH_REQUIRED');
    return bilibiliDesktop.danmaku(token, cid, index);
  }, (comments, cid) => renderer?.setComments(comments, cid), () => {
    toasts.push({ message: t('room.settings.bilibiliDanmakuFailed'), tone: 'danger' });
  });
  configure();
  session.start(props.media.cid, props.media.duration);
  const update = () => session?.update(video.currentTime);
  const events = ['timeupdate', 'seeked', 'loadedmetadata'];
  events.forEach(event => video.addEventListener(event, update));
  detach = () => events.forEach(event => video.removeEventListener(event, update));
}, { flush: 'post' });
watch(() => [props.media.cid, auth.me?.id], () => {
  if (auth.me?.id) session?.start(props.media.cid, props.media.duration);
  else session?.stop();
});
watch(() => props.settings, configure, { deep: true });
onBeforeUnmount(stop);
defineExpose({ reload: () => session?.reload() });
</script>

<template><canvas ref="canvas" class="bilibiliDanmaku" aria-hidden="true" /></template>

<style scoped>
.bilibiliDanmaku { position: absolute; inset: 0; width: 100%; height: 100%; z-index: 1; pointer-events: none; }
</style>
