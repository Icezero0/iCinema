import { http } from '@/infra/http/client';

export type JuliangWatchHistory = { episode_key: string; episode_title: string; line_key: string; line_label: string; line_source_id?: string };
export type JuliangSummary = {
  id: string; title: string; category: string; year: string; area: string;
  remarks: string; updated_at: string; poster: string;
  last_playback?: JuliangWatchHistory | null;
};
export type JuliangSearch = {
  page: number; page_count: number; total: number; page_size: number;
  categories: Array<{ id: string; parent_id: string; name: string }>;
  items: JuliangSummary[];
};
export type JuliangEpisode = { key: string; label: string; url: string; can_expand: boolean };
export type JuliangDetail = JuliangSummary & {
  description: string; director: string; cast: string;
  lines: Array<{ key: string; name: string; episodes: JuliangEpisode[] }>;
  ignored_groups: string[];
};
export type JuliangPlaybackLine = { key: string; name: string; url: string; smart: boolean; source_id?: string };
export type JuliangFavorites = Pick<JuliangSearch, 'page' | 'page_count' | 'total' | 'items'> & { ids: string[] };

export async function getJuliangFavorites(roomId: number, page: number, signal?: AbortSignal) {
  return (await http.get<JuliangFavorites>(`/resources/juliang/rooms/${roomId}/favorites`, { params: { page }, signal })).data;
}
export async function setJuliangFavorite(roomId: number, id: string, favorite: boolean) {
  const url = `/resources/juliang/rooms/${roomId}/favorites/${encodeURIComponent(id)}`;
  if (favorite) return (await http.put<{ item: JuliangSummary }>(url, undefined, { timeout: 45000 })).data.item;
  await http.delete(url);
}
export async function removeJuliangFavorites(roomId: number, contentIds: string[]) {
  await http.post(`/resources/juliang/rooms/${roomId}/favorites/remove`, { content_ids: contentIds });
}

export function createJuliangClient(base: string) {
  return {
    async categories(signal?: AbortSignal) {
      return (await http.get<{ categories: JuliangSearch['categories'] }>(`${base}/categories`, { signal, timeout: 30000 })).data;
    },
    async search(params: { q: string; category: string; hours?: string; page: number }, signal?: AbortSignal) {
      return (await http.get<JuliangSearch>(`${base}/search`, { params, signal, timeout: 30000 })).data;
    },
    async detail(id: string, signal?: AbortSignal, roomId?: number) {
      return (await http.get<JuliangDetail>(`${base}/contents/${encodeURIComponent(id)}`, { signal,
        params: roomId ? { room_id: roomId } : undefined, timeout: 30000 })).data;
    },
    async playback(id: string, episodeKey: string, signal?: AbortSignal, refresh = false) {
      return (await http.get<{ lines: JuliangPlaybackLine[]; version?: string }>(`${base}/contents/${encodeURIComponent(id)}/playback`,
        { params: { episode_key: episodeKey, ...(refresh ? { refresh: true } : {}) }, signal, timeout: 45000 })).data;
    },
  };
}

export const juliang = createJuliangClient('/resources/juliang');
