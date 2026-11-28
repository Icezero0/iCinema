<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { ArrowPathIcon, BoltIcon, BookmarkIcon, MagnifyingGlassIcon, StarIcon, XMarkIcon } from '@heroicons/vue/24/outline';
import { StarIcon as StarSolidIcon } from '@heroicons/vue/24/solid';
import { juliang, getJuliangFavorites, setJuliangFavorite, removeJuliangFavorites, type JuliangDetail, type JuliangSearch, type JuliangPlaybackLine, type JuliangFavorites, type JuliangSummary, type JuliangWatchHistory } from '@/infra/api/juliang.api';
import { getBackendErrorReason } from '@/infra/http/client';
import type { JuliangSelection } from '@/infra/realtime/roomRealtime';
import { measureHlsSpeed, type HlsSpeedResult } from '@/features/room/video/hlsSpeedTest';
import { useToastsStore } from '@/stores/toasts.store';
import BaseButton from '@/ui/base/BaseButton.vue';
import BaseIconButton from '@/ui/base/BaseIconButton.vue';
import AppIcon from '@/ui/base/AppIcon.vue';
import BaseCard from '@/ui/base/BaseCard.vue';
import BaseDialog from '@/ui/base/BaseDialog.vue';
import BaseInput from '@/ui/base/BaseInput.vue';
import BaseSelect from '@/ui/base/BaseSelect.vue';
import RowListItem from '@/ui/base/RowListItem.vue';

const props = defineProps<{ roomId: number; active: boolean; closeKey?: number; current?: JuliangSelection | null;
  sourceRevision?: number; canApply?: boolean; applying?: boolean }>();
const emit = defineEmits<{ (e: 'dialog-change', open: boolean): void;
  (e: 'select', selection: JuliangSelection, revision: number): void }>();
const { t, te } = useI18n();
const toasts = useToastsStore();
const mode = ref<'search' | 'favorites' | 'episodes' | null>(null);
const dialogOpen = computed({ get: () => mode.value !== null, set: (value: boolean) => { if (!value) close(); } });
const q = ref(''), primaryCategory = ref('0'), category = ref('0');
const results = ref<JuliangSearch | null>(null), work = ref<JuliangDetail | null>(null);
const resultList = ref<HTMLDivElement | null>(null);
const categories = ref<JuliangSearch['categories']>([]);
const searching = ref(false), loadingWork = ref(''), loadingLines = ref(false);
const groupKey = ref(''), episodeKey = ref('');
const lines = ref<JuliangPlaybackLine[]>([]), lineVersion = ref(''), selectionRevision = ref(0);
type LineSpeedState = HlsSpeedResult | { status: 'pending' | 'testing' };
const speedResults = ref<Record<string, LineSpeedState>>({}), speedTesting = ref(false);
const posterFailed = ref(false), currentPosterFailed = ref(false);
const favorites = ref<JuliangFavorites | null>(null), favoriteIds = ref<string[]>([]);
const favoritesReady = ref(false), loadingFavorites = ref(false), favoriteBusy = ref('');
const pendingFavoriteRemovals = ref(new Set<string>()), savingFavoriteRemovals = ref(false);
const favoriteSet = computed(() => new Set(favoriteIds.value.filter(id => !pendingFavoriteRemovals.value.has(id))));
const favoriteLocked = computed(() => Boolean(favoriteBusy.value) || savingFavoriteRemovals.value);
const listing = computed(() => mode.value === 'favorites' ? favorites.value : results.value);
const listingLoading = computed(() => mode.value === 'favorites' ? loadingFavorites.value : searching.value);
const dialogTitle = computed(() => mode.value === 'search' ? t('resourceSite.chooseWork')
  : mode.value === 'favorites' ? t('resourceSite.favorites') : work.value?.title || t('resourceSite.openEpisodes'));
let searchRequest: AbortController | null = null, workRequest: AbortController | null = null, lineRequest: AbortController | null = null;
let categoryRequest: AbortController | null = null;
let favoriteRequest: AbortController | null = null;
let speedRequest: AbortController | null = null;
let favoriteGeneration = 0;
let roomEpoch = 0;
const removalCommits = new Map<number, Promise<void>>();
let categoriesLoaded = false;
let alive = true;
let appliedQuery = { q: '', category: '0' };
const group = computed(() => work.value?.lines.find(item => item.key === groupKey.value));
const episode = computed(() => group.value?.episodes.find(item => item.key === episodeKey.value));
const groupOptions = computed(() => work.value?.lines.map(item => ({ value: item.key, label: item.name })) ?? []);
const lastWatchedEpisodeKey = computed(() => work.value && work.value.last_playback
  ? episodePosition(work.value, work.value.last_playback)?.episode.key ?? '' : '');
const visibleCategories = computed(() => {
  const hidden = new Set(categories.value.filter(item => item.name.replace(/\s/g, '') === 'AI制作').map(item => item.id));
  // Hide the entire branch without filtering the actual all-category results.
  let previousSize = -1;
  while (hidden.size !== previousSize) {
    previousSize = hidden.size;
    for (const item of categories.value) if (hidden.has(item.parent_id)) hidden.add(item.id);
  }
  return categories.value.filter(item => !hidden.has(item.id));
});
const categoryOptions = computed(() => [{ value: '0', label: t('resourceSite.allCategories') },
  ...visibleCategories.value.filter(item => item.parent_id === '0').map(item => ({ value: item.id, label: item.name }))]);
const subcategories = computed(() => visibleCategories.value.filter(item => item.parent_id === primaryCategory.value && primaryCategory.value !== '0'));
const subcategoryOptions = computed(() => [{ value: '0', label: subcategories.value.length ? t('resourceSite.allSubcategories') : '-' },
  ...subcategories.value.map(item => ({ value: item.id, label: item.name }))]);
watch(primaryCategory, () => { category.value = '0'; }, { flush: 'sync' });
const details = computed(() => work.value ? [
  { key: 'director', value: work.value.director }, { key: 'cast', value: work.value.cast },
  { key: 'updated', value: work.value.updated_at }, { key: 'remarks', value: work.value.remarks },
].filter(item => item.value) : []);

function notify(error: unknown) {
  const key = `resourceSite.errors.${getBackendErrorReason(error)}`;
  toasts.push({ message: t(te(key) ? key : 'resourceSite.errors.request'), tone: 'danger' });
}
function abortRequests() {
  stopLineSpeedTest();
  searchRequest?.abort(); workRequest?.abort(); lineRequest?.abort(); categoryRequest?.abort(); favoriteRequest?.abort();
  searching.value = false; loadingWork.value = ''; loadingLines.value = false;
  loadingFavorites.value = false;
}
function close() {
  endDialog(props.roomId);
}
function endDialog(roomId: number) {
  mode.value = null;
  abortRequests();
  void commitFavoriteRemovals(roomId);
}
watch(dialogOpen, open => emit('dialog-change', open), { flush: 'sync' });
watch(() => props.active, active => {
  if (!active) close();
  else {
    if (favoritesReady.value) void loadFavorites(favorites.value?.page ?? 1);
    restoreCurrent();
  }
});
watch(() => props.current, restoreCurrent, { immediate: true });
watch(() => props.roomId, (_roomId, previous) => {
  endDialog(previous); favoriteGeneration++; roomEpoch++;
  favorites.value = null; favoriteIds.value = []; favoritesReady.value = false; favoriteBusy.value = '';
  pendingFavoriteRemovals.value = new Set(); savingFavoriteRemovals.value = false;
  work.value = null; groupKey.value = ''; episodeKey.value = ''; lines.value = []; lineVersion.value = '';
});
watch(() => props.closeKey, close);
onBeforeUnmount(() => {
  void commitFavoriteRemovals();
  alive = false; abortRequests(); if (dialogOpen.value) emit('dialog-change', false);
});

function openSearch() {
  stopLineSpeedTest();
  mode.value = 'search';
  if (!categoriesLoaded) void loadCategories();
  void loadFavorites();
}
function favoriteLabel(id: string) {
  return t(favoriteSet.value.has(id) ? 'resourceSite.unfavorite' : 'resourceSite.favorite');
}
function openFavorites() {
  if (mode.value === 'favorites') return;
  stopLineSpeedTest();
  favorites.value = null;
  mode.value = 'favorites';
  void loadFavorites();
}
async function commitFavoriteRemovals(roomId = props.roomId) {
  const existing = removalCommits.get(roomId);
  if (existing) return existing;
  const ids = [...pendingFavoriteRemovals.value];
  if (!ids.length) return;
  const epoch = roomEpoch;
  savingFavoriteRemovals.value = true;
  const operation = (async () => {
    try {
      await removeJuliangFavorites(roomId, ids);
      if (alive && props.roomId === roomId && epoch === roomEpoch) {
        const removed = new Set(ids);
        favoriteIds.value = favoriteIds.value.filter(id => !removed.has(id));
        if (work.value && removed.has(work.value.id)) work.value.last_playback = null;
      }
    } catch (error) {
      if (alive && props.roomId === roomId && epoch === roomEpoch) notify(error);
    } finally {
      if (alive && props.roomId === roomId && epoch === roomEpoch) {
        for (const id of ids) pendingFavoriteRemovals.value.delete(id);
        savingFavoriteRemovals.value = false;
      }
      removalCommits.delete(roomId);
    }
  })();
  removalCommits.set(roomId, operation);
  return operation;
}
async function loadFavorites(page = 1) {
  if (!props.roomId || favoriteBusy.value) return;
  favoriteRequest?.abort();
  const request = favoriteRequest = new AbortController();
  const roomId = props.roomId, generation = favoriteGeneration;
  loadingFavorites.value = true;
  try {
    const committing = removalCommits.get(roomId);
    if (committing) {
      await committing;
      if (!alive || request.signal.aborted || roomId !== props.roomId) return;
    }
    const data = await getJuliangFavorites(roomId, page, request.signal);
    if (!alive || request.signal.aborted || roomId !== props.roomId || generation !== favoriteGeneration) return;
    favorites.value = data; favoriteIds.value = data.ids; favoritesReady.value = true;
    syncWatchHistory();
    if (page > Math.max(1, data.page_count)) void loadFavorites(Math.max(1, data.page_count));
  } catch (error) { if (alive && !request.signal.aborted && roomId === props.roomId) notify(error); }
  finally { if (favoriteRequest === request) loadingFavorites.value = false; }
}
async function toggleFavorite(item: JuliangSummary) {
  if (favoriteLocked.value || !favoritesReady.value) return;
  if (pendingFavoriteRemovals.value.has(item.id)) {
    pendingFavoriteRemovals.value.delete(item.id);
    return;
  }
  const roomId = props.roomId, remove = favoriteSet.value.has(item.id);
  favoriteRequest?.abort();
  const generation = ++favoriteGeneration;
  loadingFavorites.value = false;
  if (remove && mode.value === 'favorites') {
    pendingFavoriteRemovals.value.add(item.id);
    return;
  }
  favoriteBusy.value = item.id;
  try {
    await setJuliangFavorite(roomId, item.id, !remove);
    if (!alive || roomId !== props.roomId || generation !== favoriteGeneration) return;
    favoriteIds.value = remove ? favoriteIds.value.filter(id => id !== item.id) : [...favoriteIds.value, item.id];
    if (remove && work.value?.id === item.id) work.value.last_playback = null;
    else syncWatchHistory();
  } catch (error) { if (alive && roomId === props.roomId && generation === favoriteGeneration) notify(error); }
  finally {
    if (alive && roomId === props.roomId && generation === favoriteGeneration) {
      favoriteBusy.value = '';
    }
  }
}
function paginate(page: number) {
  if (mode.value === 'favorites') void loadFavorites(page);
  else void search(page, true);
}
async function loadCategories() {
  categoryRequest?.abort();
  const request = categoryRequest = new AbortController();
  try {
    const data = await juliang.categories(request.signal);
    if (!alive || request.signal.aborted) return;
    categories.value = data.categories;
    categoriesLoaded = true;
  } catch (error) { if (alive && !request.signal.aborted) notify(error); }
}
async function openEpisodes() {
  if (!work.value && props.current) { await selectWork(props.current.content_id); return; }
  if (!work.value) return;
  mode.value = 'episodes';
  selectionRevision.value = props.sourceRevision ?? 0;
  if (!favoritesReady.value) void loadFavorites();
  if (episode.value && !lines.value.length && !loadingLines.value) void selectEpisode(episodeKey.value);
}
function restoreCurrent() {
  syncWatchHistory();
  if (!props.active || !props.current || dialogOpen.value) return;
  if (!favoritesReady.value && !loadingFavorites.value) void loadFavorites();
  if (work.value?.id !== props.current.content_id) void selectWork(props.current.content_id, true);
  else {
    const selected = episodePosition(work.value, props.current);
    if (selected && (episodeKey.value !== selected.episode.key || lineVersion.value !== props.current.version)) {
      stopLineSpeedTest();
      lineRequest?.abort(); loadingLines.value = false;
      groupKey.value = selected.line.key; episodeKey.value = selected.episode.key;
      lines.value = []; lineVersion.value = '';
    }
  }
}
function episodePosition(data: JuliangDetail, target?: { episode_key: string; episode_title?: string } | null) {
  if (!target) return;
  const all = data.lines.flatMap(line => line.episodes.map(episode => ({ line, episode })));
  const exact = all.find(item => item.episode.key === target.episode_key);
  if (exact) return exact;
  const labels = target.episode_title ? all.filter(item => item.episode.label === target.episode_title) : [];
  return labels.length === 1 ? labels[0] : undefined;
}
function syncWatchHistory() {
  const current = props.current;
  if (!current || !favoriteIds.value.includes(current.content_id)) return;
  const history: JuliangWatchHistory = { episode_key: current.episode_key, episode_title: current.episode_title ?? '',
    line_key: current.line_key, line_label: current.line_label ?? '', line_source_id: current.line_source_id };
  if (work.value?.id === current.content_id) work.value.last_playback = history;
  const item = favorites.value?.items.find(item => item.id === current.content_id);
  if (item) item.last_playback = history;
}
async function search(page = 1, paginate = false) {
  searchRequest?.abort();
  const request = searchRequest = new AbortController();
  const query = paginate ? { ...appliedQuery } : { q: q.value.trim(), category: category.value !== '0' ? category.value : primaryCategory.value };
  searching.value = true;
  try {
    const data = await juliang.search({ ...query, page }, request.signal);
    if (!alive || request.signal.aborted) return;
    results.value = data;
    if (data.categories.length) { categories.value = data.categories; categoriesLoaded = true; }
    appliedQuery = query;
    await nextTick();
    if (!request.signal.aborted && mode.value === 'search') resultList.value?.scrollTo({ top: 0 });
  } catch (error) { if (alive && !request.signal.aborted) notify(error); }
  finally { if (searchRequest === request) searching.value = false; }
}
async function selectWork(id: string, restoring = false) {
  stopLineSpeedTest();
  workRequest?.abort(); lineRequest?.abort();
  loadingLines.value = false;
  const request = workRequest = new AbortController();
  loadingWork.value = id;
  const revision = props.sourceRevision ?? 0;
  try {
    const data = await juliang.detail(id, request.signal, props.roomId);
    if (!alive || request.signal.aborted) return;
    work.value = data; posterFailed.value = false; currentPosterFailed.value = false;
    syncWatchHistory();
    const current = props.current?.content_id === id ? props.current : null;
    const all = data.lines.flatMap(line => line.episodes.map(episode => ({ line, episode })));
    const selected = episodePosition(data, current ? { episode_key: current.episode_key, episode_title: current.episode_title ?? '' } : data.last_playback) ?? all[0];
    groupKey.value = selected?.line.key ?? '';
    episodeKey.value = selected?.episode.key ?? '';
    lines.value = []; lineVersion.value = '';
    selectionRevision.value = revision;
    if (!restoring) { mode.value = 'episodes'; await selectEpisode(episodeKey.value); }
  } catch (error) { if (alive && !request.signal.aborted) notify(error); }
  finally { if (workRequest === request) loadingWork.value = ''; }
}
async function selectGroup(key: string) {
  groupKey.value = key;
  await selectEpisode(group.value?.episodes[0]?.key ?? '');
}
async function selectEpisode(key: string, refresh = false, usePreferredLine = false) {
  stopLineSpeedTest();
  lineRequest?.abort();
  const request = lineRequest = new AbortController();
  episodeKey.value = key; lines.value = []; lineVersion.value = '';
  loadingLines.value = false;
  const selected = episode.value, id = work.value?.id;
  const preferred = props.current?.content_id === id ? props.current : work.value?.last_playback;
  if (!selected || !id) return;
  loadingLines.value = true;
  try {
    const data = await juliang.playback(id, selected.key, request.signal, refresh);
    if (!alive || request.signal.aborted) return;
    lines.value = data.lines;
    lineVersion.value = data.version ?? '';
  } catch (error) { if (alive && !request.signal.aborted) notify(error); }
  finally { if (lineRequest === request) loadingLines.value = false; }
  if (alive && !request.signal.aborted && usePreferredLine && preferred) {
    const matching = preferred.line_source_id
      ? lines.value.filter(line => line.source_id === preferred.line_source_id)
      : lines.value.filter(line => line.name === preferred.line_label);
    if (matching.length === 1) chooseLine(matching[0]!);
  }
}
function chooseLine(line: JuliangPlaybackLine) {
  if (!props.canApply || props.applying || !work.value || !episode.value || !lineVersion.value || loadingLines.value) return;
  stopLineSpeedTest();
  emit('select', { content_id: work.value.id, episode_key: episode.value.key, line_key: line.key, version: lineVersion.value }, selectionRevision.value);
}
function isCurrentLine(line: JuliangPlaybackLine) {
  return props.current?.content_id === work.value?.id && props.current?.episode_key === episodeKey.value
    && props.current?.line_key === line.key && props.current?.version === lineVersion.value;
}
function stopLineSpeedTest() {
  speedRequest?.abort(); speedRequest = null;
  speedTesting.value = false; speedResults.value = {};
}
async function testLineSpeeds() {
  if (!props.active || mode.value !== 'episodes' || speedTesting.value || loadingLines.value || !lines.value.length) return;
  stopLineSpeedTest();
  const request = speedRequest = new AbortController();
  const candidates = [...lines.value];
  speedResults.value = Object.fromEntries(candidates.map(line => [line.key, { status: 'pending' }]));
  speedTesting.value = true;
  let cursor = 0;
  async function worker() {
    while (!request.signal.aborted && cursor < candidates.length) {
      const line = candidates[cursor++]!;
      speedResults.value[line.key] = { status: 'testing' };
      try {
        const result = await measureHlsSpeed(line.url, { signal: request.signal });
        if (alive && !request.signal.aborted && speedRequest === request) speedResults.value[line.key] = result;
      } catch { /* Closing or changing selection cancels this batch. */ }
    }
  }
  try { await Promise.all([worker(), worker()]); }
  finally { if (speedRequest === request) { speedRequest = null; speedTesting.value = false; } }
}
function lineSpeedText(key: string) {
  const result = speedResults.value[key];
  if (!result) return '';
  if (result.status === 'done') {
    const speed = result.megabytesPerSecond < 0.01 ? '<0.01' : result.megabytesPerSecond.toFixed(result.megabytesPerSecond >= 10 ? 1 : 2);
    return t('resourceSite.speedResult', { speed });
  }
  if (result.status === 'timeout') return t('resourceSite.speedStates.error');
  return t(`resourceSite.speedStates.${result.status}`);
}
function lineSpeedTitle(key: string) {
  const result = speedResults.value[key];
  if (result?.status === 'done') return t('resourceSite.speedDetails', { latency: Math.round(result.latencyMs), size: Math.round(result.bytes / 1000) });
  if (result?.status === 'timeout') return t('resourceSite.speedStates.timeout');
  return result?.status === 'error' ? t('resourceSite.speedUnavailable') : lineSpeedText(key);
}
</script>

<template>
  <div class="resourceControl">
    <BaseCard class="currentWork" :class="{ currentWorkWithPoster: work?.poster && !currentPosterFailed }">
      <div v-if="work" class="currentWorkBody">
        <img v-if="work.poster && !currentPosterFailed" class="currentWorkPoster" :src="work.poster" :alt="work.title"
          loading="lazy" decoding="async" referrerpolicy="no-referrer" @error="currentPosterFailed = true" />
        <div class="currentWorkText">
          <div class="currentWorkTitle"><strong>{{ work.title }}</strong>
            <BaseIconButton :aria-label="favoriteLabel(work.id)" :title="favoriteLabel(work.id)" :aria-pressed="favoriteSet.has(work.id)"
              :disabled="!favoritesReady || favoriteLocked" :class="['favoriteButton', { favoriteActive: favoriteSet.has(work.id) }]" @click="toggleFavorite(work)">
              <AppIcon :icon="favoriteSet.has(work.id) ? StarSolidIcon : StarIcon" :size="21" />
            </BaseIconButton>
          </div>
          <span class="muted">{{ [work.category, work.year, work.area].filter(Boolean).join(' · ') }}</span>
          <span v-if="current && current.content_id === work.id" class="muted">{{ [current.episode_title, current.line_label].filter(Boolean).join(' · ') }}</span>
        </div>
      </div>
      <span v-else class="muted">{{ current?.title || t('resourceSite.noWork') }}</span>
    </BaseCard>
    <div class="actions">
      <BaseIconButton class="favoritesTrigger" :aria-label="t('resourceSite.favorites')" :title="t('resourceSite.favorites')" @click="openFavorites">
        <AppIcon :icon="BookmarkIcon" :size="21" />
      </BaseIconButton>
      <BaseButton @click="openSearch">{{ t('resourceSite.chooseWork') }}</BaseButton>
      <BaseButton variant="primary" :disabled="!work && !current" @click="openEpisodes">{{ t('resourceSite.openEpisodes') }}</BaseButton>
    </div>
    <BaseDialog v-model="dialogOpen" content-height :max-width="860" :z-index="120"
      :aria-label="dialogTitle">
      <BaseCard class="resourceDialog" :class="{ searchDialog: mode === 'search' || mode === 'favorites' }">
        <header>
          <div class="dialogHeading"><h2>{{ dialogTitle }}</h2>
            <BaseIconButton v-if="work && mode === 'episodes'" :aria-label="favoriteLabel(work.id)" :title="favoriteLabel(work.id)"
              :aria-pressed="favoriteSet.has(work.id)" :disabled="!favoritesReady || favoriteLocked"
              :class="['favoriteButton', { favoriteActive: favoriteSet.has(work.id) }]" @click="toggleFavorite(work)">
              <AppIcon :icon="favoriteSet.has(work.id) ? StarSolidIcon : StarIcon" :size="21" />
            </BaseIconButton>
          </div>
          <div class="headerActions">
            <BaseIconButton :aria-label="t('common.close')" :title="t('common.close')" @click="close">
              <AppIcon :icon="XMarkIcon" :size="22" />
            </BaseIconButton>
          </div>
        </header>
        <template v-if="mode === 'search' || mode === 'favorites'">
          <form v-if="mode === 'search'" class="searchForm" @submit.prevent="search()">
            <BaseInput v-model="q" type="search" maxlength="120" :aria-label="t('resourceSite.keyword')" :placeholder="t('resourceSite.placeholder')" />
            <BaseSelect v-model="primaryCategory" :options="categoryOptions" :aria-label="t('resourceSite.primaryCategory')" />
            <BaseSelect v-model="category" :options="subcategoryOptions" :disabled="!subcategories.length" :aria-label="t('resourceSite.secondaryCategory')" />
            <BaseButton class="searchSubmit" type="submit" variant="primary" :loading="searching"
              :aria-label="t('resourceSite.search')" :title="t('resourceSite.search')">
              <AppIcon :icon="MagnifyingGlassIcon" :size="20" />
            </BaseButton>
          </form>
          <div v-if="listing || listingLoading" class="resultsHeader"><h3 v-if="mode === 'search'">{{ t('resourceSite.results') }}</h3><span v-if="listing" class="muted">{{ t('resourceSite.total', { count: listing.total }) }}</span></div>
          <div v-if="listing || listingLoading" ref="resultList" class="resultList" :aria-busy="listingLoading">
            <p v-if="listingLoading && !listing" class="muted" role="status">{{ t('common.loading') }}</p>
            <p v-else-if="listing && !listing.items.length" class="muted">{{ t(mode === 'favorites' ? 'resourceSite.noFavorites' : 'resourceSite.empty') }}</p>
            <RowListItem v-for="item in listing?.items" :key="item.id" :interactive="false" dense class="resultRow" :class="{ selected: work?.id === item.id }">
              <button class="resultButton" type="button" :aria-pressed="work?.id === item.id" @click="selectWork(item.id)">
                <img v-if="item.poster" :src="item.poster" alt="" loading="lazy" referrerpolicy="no-referrer" />
                <span class="resultText"><strong>{{ item.title }}</strong><span class="muted">{{ [item.category, item.year, item.area, item.remarks].filter(Boolean).join(' · ') }}</span>
                  <span v-if="item.last_playback?.episode_title" class="muted">{{ t('resourceSite.lastWatched') }} · {{ item.last_playback.episode_title }}</span>
                </span>
                <span v-if="loadingWork === item.id" class="resultLoading muted">{{ t('common.loading') }}</span>
              </button>
              <template #right>
                <BaseIconButton :aria-label="favoriteLabel(item.id)" :title="favoriteLabel(item.id)" :aria-pressed="favoriteSet.has(item.id)"
                  :disabled="!favoritesReady || favoriteLocked" :class="['favoriteButton', { favoriteActive: favoriteSet.has(item.id) }]" @click="toggleFavorite(item)">
                  <AppIcon :icon="favoriteSet.has(item.id) ? StarSolidIcon : StarIcon" :size="21" />
                </BaseIconButton>
              </template>
            </RowListItem>
          </div>
          <footer v-if="listing && listing.page_count > 1" class="pagination">
            <BaseButton :disabled="listingLoading || listing.page <= 1" @click="paginate(listing.page - 1)">{{ t('resourceSite.previous') }}</BaseButton>
            <span class="muted">{{ listing.page }} / {{ Math.max(1, listing.page_count) }}</span>
            <BaseButton :disabled="listingLoading || listing.page >= listing.page_count" @click="paginate(listing.page + 1)">{{ t('resourceSite.next') }}</BaseButton>
          </footer>
        </template>
        <template v-else-if="mode === 'episodes' && work">
          <div v-if="work.description || details.length || (work.poster && !posterFailed)" class="workOverview">
            <img v-if="work.poster && !posterFailed" class="workPoster" :src="work.poster" :alt="work.title" referrerpolicy="no-referrer" @error="posterFailed = true" />
            <div class="workText">
              <p v-if="work.description" class="description">{{ work.description }}</p>
              <hr v-if="work.description && details.length" />
              <dl><div v-for="item in details" :key="item.key"><dt>{{ t(`resourceSite.details.${item.key}`) }}</dt><dd>{{ item.value }}</dd></div></dl>
            </div>
          </div>
          <BaseCard class="selectionCard">
            <div class="resultsHeader"><h3>{{ t('resourceSite.episodes') }}</h3>
              <BaseSelect v-if="groupOptions.length > 1" :model-value="groupKey" :options="groupOptions" :disabled="applying" width="180px" :aria-label="t('resourceSite.group')" @update:model-value="selectGroup" />
            </div>
            <div class="episodeGrid cardScroll">
              <BaseButton v-for="item in group?.episodes" :key="item.key" :variant="episodeKey === item.key ? 'primary' : 'default'"
                :disabled="applying" :aria-pressed="episodeKey === item.key" @click="selectEpisode(item.key, false, true)">
                <span class="episodeLabel">{{ item.label }}<span v-if="lastWatchedEpisodeKey === item.key" class="lastWatched">{{ t('resourceSite.lastWatched') }}</span></span>
              </BaseButton>
              <p v-if="!group?.episodes.length" class="muted">{{ t('resourceSite.noEpisodes') }}</p>
            </div>
          </BaseCard>
          <BaseCard class="selectionCard">
            <div class="resultsHeader"><h3>{{ t('resourceSite.lines') }}</h3>
              <div class="lineActions">
              <BaseIconButton :disabled="!lines.length || loadingLines || speedTesting" :aria-busy="speedTesting"
                :aria-label="t('resourceSite.speedTest')" :title="t(speedTesting ? 'resourceSite.speedStates.testing' : 'resourceSite.speedTest')" @click="testLineSpeeds">
                <AppIcon :icon="BoltIcon" :size="19" :class="{ speedPending: speedTesting }" />
              </BaseIconButton>
              <BaseIconButton :disabled="!episode || loadingLines" :aria-label="t('resourceSite.refreshLines')" :title="t('resourceSite.refreshLines')" @click="selectEpisode(episodeKey, true)">
                <AppIcon :icon="ArrowPathIcon" :size="19" :class="{ refreshing: loadingLines }" />
              </BaseIconButton>
              </div>
            </div>
            <div class="lineGrid cardScroll">
              <span v-if="loadingLines" class="muted" role="status">{{ t('resourceSite.loadingLines') }}</span>
              <span v-else-if="!lines.length" class="muted">{{ t('resourceSite.noLines') }}</span>
              <BaseButton v-for="line in lines" :key="line.key" class="lineOption" :disabled="!canApply || applying || !lineVersion"
                :variant="isCurrentLine(line) ? 'primary' : 'default'" :aria-pressed="isCurrentLine(line)"
                :aria-label="t('resourceSite.playLine', { name: line.name })" @click="chooseLine(line)">
                <span class="lineLabel">{{ line.name }}
                  <span v-if="speedResults[line.key]" class="lineSpeed" role="status" :title="lineSpeedTitle(line.key)"
                    :class="{ lineSpeedFailed: speedResults[line.key]?.status === 'error' || speedResults[line.key]?.status === 'timeout' }">{{ lineSpeedText(line.key) }}</span>
                </span>
              </BaseButton>
            </div>
          </BaseCard>
        </template>
      </BaseCard>
    </BaseDialog>
  </div>
</template>

<style scoped>
.resourceControl { display: grid; gap: 10px; min-width: 0; }
.currentWork { display: grid; gap: 7px; overflow-wrap: anywhere; font-size: 13px; }
.currentWorkWithPoster { padding: 6px; }
.currentWorkBody { display: flex; align-items: flex-start; gap: 12px; min-width: 0; }
.currentWorkPoster { width: 80px; height: 116px; object-fit: cover; flex-shrink: 0; border-radius: 8px; }
.currentWorkText { display: grid; gap: 7px; flex: 1; min-width: 0; }
.currentWorkWithPoster .currentWorkText { padding: 1px 8px 8px 0; }
.currentWorkTitle, .dialogHeading { display: flex; align-items: center; gap: 8px; min-width: 0; }
.currentWorkTitle > strong, .dialogHeading > h2 { min-width: 0; overflow-wrap: anywhere; }
.favoriteButton { flex-shrink: 0; color: var(--c-text-muted); }
.favoriteButton.favoriteActive { color: #f4c542; }
.refreshing { animation: refreshSpin 1s linear infinite; }
@keyframes refreshSpin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .refreshing { animation: none; } }
.muted { color: var(--c-text-muted); font-size: 12px; }
.actions, .headerActions { display: flex; justify-content: flex-end; gap: 8px; flex-shrink: 0; }
.actions { flex-wrap: wrap; }
.actions :deep(button) { height: 34px; min-height: 34px; font-size: 12px; padding: 0 10px; }
.actions .favoritesTrigger { width: 34px; padding: 0; margin-right: auto; }
.resourceDialog { padding: 20px; display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; min-width: 0; }
.searchDialog { display: flex; flex-direction: column; max-height: calc(100dvh - 32px); }
.searchDialog > * { flex-shrink: 0; }
.searchDialog > .resultList { flex: 0 1 auto; }
header, .resultsHeader { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
h2, h3 { margin: 0; overflow-wrap: anywhere; font-size: 16px; }
h3 { font-size: 14px; }
.searchForm { display: grid; grid-template-columns: minmax(0, 1fr) repeat(2, minmax(0, 145px)) auto; gap: 10px; align-items: center; }
.searchForm > * { min-width: 0; }
.searchSubmit { width: 40px; padding: 0; justify-self: end; }
.resultList { display: grid; align-content: start; gap: 8px; max-height: min(440px, 49dvh); min-height: 0; overflow-y: auto; overscroll-behavior: contain; scrollbar-gutter: stable; }
.resultList > p { margin: 4px 0; }
.resultList :deep(.item.resultRow) { padding: 0; }
.resultRow.selected { border-color: var(--c-primary); background: color-mix(in srgb, var(--c-primary) 8%, var(--c-surface)); }
.resultRow :deep(.lr) { gap: 0; }
.resultRow :deep(.right) { padding-right: 6px; }
.resultButton { display: flex; align-items: center; gap: 12px; width: 100%; padding: 10px 12px; border: 0; border-radius: inherit; background: transparent; text-align: start; color: var(--c-text); cursor: pointer; }
.resultButton * { cursor: inherit; }
.resultButton:hover { background: var(--c-hover); }
.resultButton:focus-visible { outline: 2px solid var(--c-primary); outline-offset: -2px; }
.resultButton img { width: 40px; height: 56px; object-fit: cover; border-radius: 5px; flex-shrink: 0; }
.resultText { display: grid; gap: 7px; flex: 1; min-width: 0; overflow-wrap: anywhere; }
.resultLoading { flex-shrink: 0; }
.pagination { display: flex; justify-content: flex-end; align-items: center; gap: 12px; }
.workOverview { --overview-height: min(240px, 25dvh); display: flex; gap: 16px; height: var(--overview-height); overflow: hidden; }
.workPoster { width: calc(var(--overview-height) * 2 / 3); height: 100%; object-fit: cover; flex-shrink: 0; border-radius: var(--r-2); }
.workText { flex: 1; min-width: 0; height: 100%; box-sizing: border-box; padding: 12px; border: 1px solid var(--c-border); border-radius: var(--r-2); overflow-y: auto; overscroll-behavior: contain; color: var(--c-text-muted); font-size: 13px; line-height: 1.7; overflow-wrap: anywhere; }
.description { margin: 0; white-space: pre-wrap; }
hr { border: 0; border-top: 1px solid var(--c-border); opacity: .65; margin: 12px 0; }
dl { margin: 0; display: grid; gap: 5px; } dl > div { display: flex; gap: 8px; } dt { flex-shrink: 0; color: var(--c-text); font-weight: 600; } dd { margin: 0; }
.selectionCard { display: grid; gap: 12px; padding: 14px; min-width: 0; }
.cardScroll { overflow-y: auto; overscroll-behavior: contain; scrollbar-gutter: stable; padding: 2px; }
.episodeGrid { display: grid; grid-template-columns: repeat(auto-fill, minmax(105px, 1fr)); gap: 8px; max-height: min(200px, 23dvh); }
.episodeGrid :deep(button) { height: auto; min-height: 38px; padding: 8px; font-size: 12px; }
.episodeLabel { display: grid; gap: 5px; }
.lastWatched { font-size: 10px; opacity: .8; }
.lineGrid { display: flex; flex-wrap: wrap; gap: 8px; max-height: min(150px, 17dvh); }
.lineActions { display: inline-flex; align-items: center; gap: 4px; }
.lineOption { height: auto; min-height: 40px; padding: 8px 14px; min-width: 100px; max-width: 100%; }
.lineOption.primary { border-color: var(--c-primary); background: color-mix(in srgb, var(--c-primary) 12%, var(--c-surface)); color: var(--c-text); }
.lineOption.primary:hover:not(:disabled) { background: color-mix(in srgb, var(--c-primary) 20%, var(--c-surface)); }
.lineLabel { display: grid; gap: 5px; }
.lineSpeed { color: color-mix(in srgb, var(--c-primary) 75%, var(--c-text)); font-size: 11px; line-height: 1.4; text-align: center; }
.lineSpeedFailed { color: var(--c-danger); }
.speedPending { animation: speedPulse 1s ease-in-out infinite alternate; }
@keyframes speedPulse { to { opacity: .35; } }
@media (prefers-reduced-motion: reduce) { .speedPending { animation: none; } }
@media (max-width: 640px) {
  .resourceDialog { padding: 14px; gap: 12px; }
  .searchDialog { max-height: calc(100dvh - 24px); }
  .searchForm { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .searchForm > :first-child { grid-column: 1 / -1; grid-row: 1; padding-right: 52px; }
  .searchForm > :last-child { grid-column: 2; grid-row: 1; width: 36px; height: 36px; min-height: 36px; margin-right: 2px; z-index: 1; }
  .resultList { max-height: min(340px, 44dvh); }
  .resultButton { flex-wrap: wrap; gap: 8px; padding: 10px; }
  .resultLoading { flex-basis: 100%; text-align: end; }
  .pagination { justify-content: space-between; gap: 8px; }
  .pagination :deep(button) { padding: 0 10px; }
  .workOverview { --overview-height: min(180px, 22dvh); gap: 10px; }
  .workText { padding: 9px; }
}
</style>
