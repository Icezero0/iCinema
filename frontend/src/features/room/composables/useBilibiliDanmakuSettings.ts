import { ref, watch, type ComputedRef } from 'vue';

export type BilibiliDanmakuSettings = {
  enabled: boolean; opacity: number; density: number; fontScale: number; area: number;
};
export const DEFAULT_BILIBILI_DANMAKU: Readonly<BilibiliDanmakuSettings> = {
  enabled: true, opacity: 0.85, density: 1, fontScale: 1, area: 0.5,
};

function clamp(value: unknown, min: number, max: number, fallback: number) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
}
export function normalizeBilibiliDanmaku(value: Partial<BilibiliDanmakuSettings> | null): BilibiliDanmakuSettings {
  return {
    enabled: typeof value?.enabled === 'boolean' ? value.enabled : DEFAULT_BILIBILI_DANMAKU.enabled,
    opacity: clamp(value?.opacity, 0.2, 1, DEFAULT_BILIBILI_DANMAKU.opacity),
    density: clamp(value?.density, 0, 1, DEFAULT_BILIBILI_DANMAKU.density),
    fontScale: clamp(value?.fontScale, 0.8, 1.2, DEFAULT_BILIBILI_DANMAKU.fontScale),
    area: [0.25, 0.5, 1].includes(value?.area ?? 0) ? value!.area! : DEFAULT_BILIBILI_DANMAKU.area,
  };
}
export function equalBilibiliDanmaku(a: BilibiliDanmakuSettings, b: BilibiliDanmakuSettings) {
  return (Object.keys(DEFAULT_BILIBILI_DANMAKU) as Array<keyof BilibiliDanmakuSettings>)
    .every(key => a[key] === b[key]);
}

export function useBilibiliDanmakuSettings(roomId: ComputedRef<number>, userId: ComputedRef<number>) {
  const key = () => `icinema:bilibili-danmaku:${userId.value}:${roomId.value}`;
  function load() {
    try {
      return normalizeBilibiliDanmaku(userId.value ? JSON.parse(localStorage.getItem(key()) || 'null') : null);
    } catch { return { ...DEFAULT_BILIBILI_DANMAKU }; }
  }
  const settings = ref(load());
  watch([roomId, userId], () => { settings.value = load(); });
  function save(value: BilibiliDanmakuSettings) {
    settings.value = normalizeBilibiliDanmaku(value);
    try {
      if (roomId.value && userId.value) localStorage.setItem(key(), JSON.stringify(settings.value));
    } catch { /* Local preferences are best-effort. */ }
  }
  return { bilibiliDanmakuSettings: settings, setBilibiliDanmakuSettings: save };
}
