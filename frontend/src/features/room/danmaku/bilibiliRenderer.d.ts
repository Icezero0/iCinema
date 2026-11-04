import type { BilibiliDanmakuComment } from '@/infra/bilibili-desktop';

export class DanmakuOverlay {
  constructor(canvas: HTMLCanvasElement, video: HTMLVideoElement);
  setComments(comments: BilibiliDanmakuComment[], sourceId?: string | number): void;
  configure(settings: { enabled?: boolean; opacity?: number; density?: number; scale?: number; area?: number }): void;
  destroy(): void;
}
