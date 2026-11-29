import { http } from '@/infra/http/client';
import type { SiteRole } from './users.api';

export type StatisticsOverview = {
  users_total: number;
  users_new_24h: number;
  rooms_total: number;
  room_memberships_total: number;
  generated_at: string;
  users_online: number;
  users_active_24h: number;
  collection_enabled: boolean;
  collection_delayed: boolean;
};
export type StatisticsUser = {
  id: number;
  username: string | null;
  site_role: SiteRole;
  created_at: string;
  owned_room_count: number;
  joined_room_count: number;
  online: boolean;
  last_seen_at: string | null;
  active_seconds_30d: number;
  playing_seconds_30d: number;
};
export type StatisticsUsers = {
  items: StatisticsUser[];
  total: number;
  page: number;
  page_size: number;
  total_pages: number;
};
export type StatisticsSort = 'newest' | 'oldest' | 'owned_rooms' | 'joined_rooms';
export type StatisticsPeriod = 'year' | 'month' | 'week' | 'day';
export type StatisticsIPList = {
  items: Array<{ ip: string; first_seen_at: string; last_seen_at: string }>;
  total: number; page: number; page_size: number; total_pages: number;
};
export type StatisticsUsagePoint = {
  start_at: string; end_at: string; available: boolean;
  online_seconds: number; active_seconds: number; room_seconds: number; playing_seconds: number;
};
export type StatisticsUserProfile = {
  user: StatisticsUser;
  period: StatisticsPeriod;
  anchor: string;
  range_start: string;
  range_end: string;
  available_from: string;
  generated_at: string;
  clients_since: string;
  window_days: number;
  active_days: number;
  online_seconds: number;
  active_seconds: number;
  room_seconds: number;
  playing_seconds: number;
  points: StatisticsUsagePoint[];
  clients: Array<{ client_type: string; platform: string; app_version: string | null; sessions: number }>;
};
export type StatisticsUserQuery = { q: string; role: SiteRole | 'all'; sort: StatisticsSort };

export async function getStatisticsOverview(signal?: AbortSignal) {
  return (await http.get<StatisticsOverview>('/admin/statistics/overview', { signal })).data;
}
export async function getStatisticsUserProfile(userId: number, period: StatisticsPeriod, anchor: string, signal?: AbortSignal) {
  return (await http.get<StatisticsUserProfile>(`/admin/statistics/users/${userId}`, { params: { period, anchor }, signal })).data;
}
export async function getStatisticsUserIPs(userId: number, page = 1, signal?: AbortSignal) {
  return (await http.get<StatisticsIPList>(`/admin/statistics/users/${userId}/ips`, {
    params: { page, page_size: 10 }, signal,
  })).data;
}
export async function getStatisticsUsers(query: StatisticsUserQuery, page: number, signal?: AbortSignal) {
  return (await http.get<StatisticsUsers>('/admin/statistics/users', {
    params: { ...query, role: query.role === 'all' ? undefined : query.role, page, page_size: 20 }, signal,
  })).data;
}
