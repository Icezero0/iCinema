<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { ArrowPathIcon, BoltIcon, ExclamationTriangleIcon, FilmIcon, MagnifyingGlassIcon, SignalIcon, UserGroupIcon, UserPlusIcon, UsersIcon } from '@heroicons/vue/24/outline';
import { getStatisticsOverview, getStatisticsUsers, type StatisticsOverview, type StatisticsUsers,
  type StatisticsSort, type StatisticsUserQuery } from '@/infra/api/statistics.api';
import { useAuthStore } from '@/stores/auth.store';
import { useToastsStore } from '@/stores/toasts.store';
import { formatLocalDateTime } from '@/utils/datetime';
import AppPageShell from '@/ui/layout/AppPageShell.vue';
import BaseButton from '@/ui/base/BaseButton.vue';
import BaseCard from '@/ui/base/BaseCard.vue';
import BaseIconButton from '@/ui/base/BaseIconButton.vue';
import BaseInput from '@/ui/base/BaseInput.vue';
import BasePill from '@/ui/base/BasePill.vue';
import BaseSelect from '@/ui/base/BaseSelect.vue';
import RowListItem from '@/ui/base/RowListItem.vue';
import AppIcon from '@/ui/base/AppIcon.vue';
import StatisticsUserDialog from '@/features/statistics/StatisticsUserDialog.vue';
import { formatStatisticsDuration as duration } from '@/features/statistics/formatDuration';

const { t, locale } = useI18n();
const auth = useAuthStore(), toasts = useToastsStore();
const overview = ref<StatisticsOverview | null>(null), users = ref<StatisticsUsers | null>(null);
const loadingOverview = ref(false), loadingUsers = ref(false);
const q = ref(''), role = ref<StatisticsUserQuery['role']>('all'), sort = ref<StatisticsSort>('newest');
const listAnchor = ref<HTMLDivElement | null>(null);
const profileOpen = ref(false), profileUserId = ref<number | null>(null);
let applied: StatisticsUserQuery = { q: '', role: 'all', sort: 'newest' };
let overviewRequest: AbortController | null = null, usersRequest: AbortController | null = null;
let alive = true;
const numberFormat = computed(() => new Intl.NumberFormat(locale.value));
const number = (value: number) => numberFormat.value.format(value);
const metrics = computed(() => [
  { key: 'users_total', icon: UsersIcon }, { key: 'users_online', icon: SignalIcon },
  { key: 'users_new_24h', icon: UserPlusIcon }, { key: 'users_active_24h', icon: BoltIcon },
  { key: 'rooms_total', icon: FilmIcon }, { key: 'room_memberships_total', icon: UserGroupIcon },
] as const);
const roleOptions = computed(() => [
  { value: 'all', label: t('statistics.allRoles') }, { value: 'user', label: t('statistics.roles.user') },
  { value: 'admin', label: t('statistics.roles.admin') },
]);
const sortOptions = computed(() => (['newest', 'oldest', 'owned_rooms', 'joined_rooms'] as const)
  .map(value => ({ value, label: t(`statistics.sort.${value}`) })));

function abortRequests() {
  overviewRequest?.abort(); usersRequest?.abort();
  loadingOverview.value = false; loadingUsers.value = false;
}
function notify() {
  const message = t('statistics.loadFailed');
  if (!toasts.items.some(item => item.message === message)) toasts.push({ message, tone: 'danger' });
}
async function loadOverview() {
  if (!auth.canViewStatistics) return;
  overviewRequest?.abort();
  const request = overviewRequest = new AbortController();
  loadingOverview.value = true;
  try {
    const data = await getStatisticsOverview(request.signal);
    if (alive && !request.signal.aborted && auth.canViewStatistics) overview.value = data;
  } catch { if (alive && !request.signal.aborted && auth.canViewStatistics) notify(); }
  finally { if (overviewRequest === request) loadingOverview.value = false; }
}
async function loadUsers(page = 1, query = applied, scroll = false) {
  if (!auth.canViewStatistics) return;
  usersRequest?.abort();
  const request = usersRequest = new AbortController();
  const submitted = { ...query };
  loadingUsers.value = true;
  try {
    const data = await getStatisticsUsers(submitted, page, request.signal);
    if (!alive || request.signal.aborted || !auth.canViewStatistics) return;
    if (data.total > 0 && page > data.total_pages) { void loadUsers(data.total_pages, submitted, scroll); return; }
    users.value = data; applied = submitted;
    if (scroll) {
      await nextTick();
      if (!request.signal.aborted) listAnchor.value?.scrollIntoView({ block: 'start', behavior: 'auto' });
    }
  } catch { if (alive && !request.signal.aborted && auth.canViewStatistics) notify(); }
  finally { if (usersRequest === request) loadingUsers.value = false; }
}
function search() { void loadUsers(1, { q: q.value.trim(), role: role.value, sort: sort.value }); }
function refresh() { void loadOverview(); void loadUsers(users.value?.page ?? 1); }
function changePage(page: number) { void loadUsers(page, applied, true); }
function openProfile(userId: number) { profileUserId.value = userId; profileOpen.value = true; }

watch(() => [auth.me?.id, auth.canViewStatistics] as const, () => {
  abortRequests(); overview.value = null; users.value = null;
  profileOpen.value = false; profileUserId.value = null;
  if (auth.canViewStatistics) refresh();
}, { immediate: true });
onBeforeUnmount(() => { alive = false; abortRequests(); });
</script>

<template>
  <AppPageShell v-if="auth.canViewStatistics" :title="t('statistics.title')" :max-width="1120">
    <template #actions>
      <AppIcon v-if="overview?.collection_delayed" :icon="ExclamationTriangleIcon" :size="20" :title="t('statistics.collectionDelayed')" />
      <BaseIconButton :disabled="loadingOverview || loadingUsers" :aria-label="t('statistics.refresh')" :title="t('statistics.refresh')" @click="refresh">
        <AppIcon :icon="ArrowPathIcon" :size="20" :class="{ refreshing: loadingOverview || loadingUsers }" />
      </BaseIconButton>
    </template>
    <div class="statisticsPage">
      <div class="metrics" :aria-busy="loadingOverview">
        <BaseCard v-for="metric in metrics" :key="metric.key" class="metricCard" :title="t(`statistics.metricHints.${metric.key}`)">
          <span class="metricIcon"><AppIcon :icon="metric.icon" :size="23" /></span>
          <div class="metricText"><span class="muted">{{ t(`statistics.metrics.${metric.key}`) }}</span>
            <strong>{{ overview ? number(overview[metric.key] ?? 0) : '—' }}</strong>
          </div>
        </BaseCard>
      </div>
      <BaseCard class="usersCard">
        <header><h2>{{ t('statistics.users') }}</h2><span v-if="users" class="muted">{{ t('statistics.total', { count: number(users.total) }) }}</span></header>
        <form class="filters" @submit.prevent="search">
          <BaseInput v-model="q" type="search" maxlength="120" :placeholder="t('statistics.searchPlaceholder')" :aria-label="t('statistics.searchPlaceholder')" />
          <BaseSelect v-model="role" :options="roleOptions" :aria-label="t('statistics.role')" />
          <BaseSelect v-model="sort" :options="sortOptions" :aria-label="t('statistics.sortLabel')" />
          <BaseIconButton type="submit" class="searchButton" :disabled="loadingUsers" :aria-label="t('statistics.search')" :title="t('statistics.search')">
            <AppIcon :icon="MagnifyingGlassIcon" :size="20" />
          </BaseIconButton>
        </form>
        <div ref="listAnchor" class="userList" :aria-busy="loadingUsers">
          <p v-if="loadingUsers && !users" class="empty muted" role="status">{{ t('common.loading') }}</p>
          <div v-else-if="!users" class="empty"><BaseButton @click="refresh">{{ t('statistics.retry') }}</BaseButton></div>
          <p v-else-if="!users.items.length" class="empty muted">{{ t('statistics.empty') }}</p>
          <RowListItem v-for="user in users?.items" :key="user.id" interactive dense class="userRow" role="button" tabindex="0"
            :aria-label="t('statistics.viewUser', { name: user.username || `#${user.id}` })" @click="openProfile(user.id)"
            @keydown.enter="openProfile(user.id)" @keydown.space.prevent="openProfile(user.id)">
            <template #left><span class="userId muted">#{{ user.id }}</span></template>
            <div class="userName"><span v-if="user.online" class="onlineDot" :title="t('statistics.online')" /><strong>{{ user.username || t('statistics.unnamed') }}</strong>
              <BasePill v-if="user.site_role === 'admin'" tone="accent" size="sm">{{ t('statistics.roles.admin') }}</BasePill>
            </div>
            <time class="registered muted" :datetime="user.created_at">{{ t('statistics.registeredAt', { time: formatLocalDateTime(user.created_at) }) }}</time>
            <span class="usage muted" :title="t('statistics.last30Days')">{{ t('statistics.usageLine', { active: duration(user.active_seconds_30d ?? 0), playing: duration(user.playing_seconds_30d ?? 0) }) }}</span>
            <template #right><dl class="roomCounts">
              <div><dt>{{ t('statistics.ownedRooms') }}</dt><dd>{{ number(user.owned_room_count) }}</dd></div>
              <div><dt :title="t('statistics.joinedRoomsTitle')">{{ t('statistics.joinedRooms') }}</dt><dd>{{ number(user.joined_room_count) }}</dd></div>
            </dl></template>
          </RowListItem>
        </div>
        <footer v-if="users && users.total_pages > 1" class="pagination">
          <BaseButton :disabled="loadingUsers || users.page <= 1" @click="changePage(users.page - 1)">{{ t('statistics.previous') }}</BaseButton>
          <span class="muted">{{ t('statistics.page', { page: users.page, pages: users.total_pages }) }}</span>
          <BaseButton :disabled="loadingUsers || users.page >= users.total_pages" @click="changePage(users.page + 1)">{{ t('statistics.next') }}</BaseButton>
        </footer>
      </BaseCard>
    </div>
    <StatisticsUserDialog v-model="profileOpen" :user-id="profileUserId" />
  </AppPageShell>
</template>

<style scoped>
.statisticsPage { display: grid; gap: 18px; min-width: 0; }
.metrics { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
.metricCard { display: flex; align-items: center; gap: 12px; min-width: 0; }
.metricIcon { display: grid; place-items: center; width: 44px; height: 44px; flex-shrink: 0; border-radius: var(--r-2); background: color-mix(in srgb, var(--c-primary) 12%, transparent); color: var(--c-primary); }
.metricText { display: grid; gap: 8px; min-width: 0; overflow-wrap: anywhere; }
.metricText strong { font-size: 25px; line-height: 1.2; font-variant-numeric: tabular-nums; }
.usersCard { display: grid; gap: 16px; min-width: 0; }
header { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
h2 { margin: 0; font-size: 18px; }
.muted { color: var(--c-text-muted); font-size: 12px; }
.filters { display: grid; grid-template-columns: minmax(0, 1fr) 150px 170px auto; gap: 10px; }
.filters > * { min-width: 0; }
.filters :deep(.selectRoot) { min-width: 0; }
.searchButton { width: 40px; height: 40px; }
.userList { display: grid; gap: 8px; min-width: 0; scroll-margin-top: 80px; }
.userName { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; overflow-wrap: anywhere; }
.userId { display: block; min-width: 40px; max-width: 70px; overflow-wrap: anywhere; }
.registered { display: block; margin-top: 6px; }
.usage { display: block; margin-top: 6px; }
.onlineDot { width: 7px; height: 7px; border-radius: 50%; background: #35a26b; flex-shrink: 0; }
.userRow, .userRow :deep(*) { cursor: pointer; }
.userRow:focus-visible { outline: 2px solid var(--c-primary); outline-offset: 2px; }
.roomCounts { display: grid; grid-template-columns: repeat(2, minmax(65px, 1fr)); gap: 18px; margin: 0; text-align: center; }
.roomCounts dt { font-size: 12px; color: var(--c-text-muted); }
.roomCounts dd { margin: 5px 0 0; font-size: 17px; font-variant-numeric: tabular-nums; }
.empty { padding: 22px 0; text-align: center; margin: 0; }
.pagination { display: flex; align-items: center; justify-content: flex-end; gap: 12px; }
.refreshing { animation: spin 1s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .refreshing { animation: none; } }
@media (max-width: 900px) { .metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (max-width: 640px) {
  .metricCard { gap: 9px; padding: 12px; }
  .metricIcon { width: 32px; height: 32px; }
  .metricText strong { font-size: 22px; }
  .filters { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .filters > :first-child { grid-column: 1 / -1; grid-row: 1; padding-right: 48px; }
  .searchButton { grid-column: 2; grid-row: 1; justify-self: end; width: 36px; height: 36px; margin: 2px; z-index: 1; }
  .userList :deep(.lr) { flex-wrap: wrap; gap: 8px 12px; }
  .userList :deep(.right) { flex-basis: 100%; padding-left: 52px; }
  .roomCounts { gap: 14px; text-align: start; }
  .pagination { justify-content: space-between; gap: 8px; }
  .pagination :deep(button) { padding: 0 10px; }
}
</style>
