<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { ChevronLeftIcon, ChevronRightIcon, InformationCircleIcon, XMarkIcon } from '@heroicons/vue/24/outline';
import { getStatisticsUserIPs, getStatisticsUserProfile, type StatisticsIPList, type StatisticsPeriod, type StatisticsUsagePoint, type StatisticsUserProfile } from '@/infra/api/statistics.api';
import { useAuthStore } from '@/stores/auth.store';
import { useToastsStore } from '@/stores/toasts.store';
import { formatLocalDateTime } from '@/utils/datetime';
import { formatStatisticsDuration as duration } from './formatDuration';
import { earliestUsageDate, shiftUsagePeriod, usagePeriodBounds, usagePeriodLabel, usagePointLabel, utcDate } from './usagePeriods';
import BaseButton from '@/ui/base/BaseButton.vue';
import BaseCard from '@/ui/base/BaseCard.vue';
import BaseDialog from '@/ui/base/BaseDialog.vue';
import BaseIconButton from '@/ui/base/BaseIconButton.vue';
import AppIcon from '@/ui/base/AppIcon.vue';

const props = defineProps<{ modelValue: boolean; userId: number | null }>();
const emit = defineEmits<{ (event: 'update:modelValue', value: boolean): void }>();
const { t, locale } = useI18n(), auth = useAuthStore(), toasts = useToastsStore();
const profile = ref<StatisticsUserProfile | null>(null), loading = ref(false);
const ips = ref<StatisticsIPList | null>(null), loadingIPs = ref(false);
const periods = ['year', 'month', 'week', 'day'] as const;
const period = ref<StatisticsPeriod>('month'), anchor = ref(utcDate(new Date())), today = ref(anchor.value);
const chartPlot = ref<HTMLDivElement | null>(null), barTooltip = ref<HTMLDivElement | null>(null);
const hoveredBar = ref<{ x: number; y: number; text: string } | null>(null);
let tooltipGeneration = 0;
let request: AbortController | null = null, alive = true;
let ipsRequest: AbortController | null = null;
const open = computed({ get: () => props.modelValue && auth.canViewStatistics, set: value => emit('update:modelValue', value) });
const maxDuration = computed(() => Math.max(1, ...profile.value?.points.flatMap(point => [point.active_seconds, point.playing_seconds]) ?? []));
const hasUsage = computed(() => profile.value?.points.some(point => point.active_seconds || point.playing_seconds));
const periodLabel = computed(() => usagePeriodLabel(anchor.value, period.value, locale.value));
const partialHistory = computed(() => profile.value && new Date(profile.value.range_start) < new Date(profile.value.available_from));
const durationKeys = ['online_seconds', 'active_seconds', 'room_seconds', 'playing_seconds'] as const;
function pointTitle(point: StatisticsUsagePoint) {
  const timestamp = `${point.start_at.slice(0, period.value === 'day' ? 16 : period.value === 'year' ? 7 : 10)} UTC`;
  return `${timestamp} · ${point.available ? `${t('statistics.activeTime')} ${duration(point.active_seconds)} · ${t('statistics.playingTime')} ${duration(point.playing_seconds)}` : t('statistics.noPeriodData')}`;
}
function hideBarDuration() { tooltipGeneration++; hoveredBar.value = null; }
async function showBarDuration(target: EventTarget | null, seconds: number) {
  if (!chartPlot.value || !(target instanceof HTMLElement)) return;
  const plot = chartPlot.value.getBoundingClientRect(), bar = target.getBoundingClientRect();
  const generation = ++tooltipGeneration;
  hoveredBar.value = { x: bar.left + bar.width / 2 - plot.left, y: bar.top - plot.top - 6, text: duration(seconds) };
  await nextTick();
  if (generation !== tooltipGeneration || !hoveredBar.value) return;
  const halfWidth = (barTooltip.value?.offsetWidth ?? 80) / 2;
  hoveredBar.value.x = Math.max(halfWidth + 2, Math.min(hoveredBar.value.x, plot.width - halfWidth - 2));
}
function chartScrolled() {
  const focused = document.activeElement;
  if (focused instanceof HTMLElement && chartPlot.value?.contains(focused) && focused.dataset.duration) {
    void showBarDuration(focused, Number(focused.dataset.duration));
  } else hideBarDuration();
}
function canMove(direction: number) {
  const next = usagePeriodBounds(shiftUsagePeriod(anchor.value, period.value, direction), period.value);
  return utcDate(next.start) <= today.value && utcDate(next.end) > earliestUsageDate(today.value, period.value);
}
function setPeriod(value: StatisticsPeriod) {
  if (value === period.value) return;
  period.value = value;
  anchor.value = [earliestUsageDate(today.value, value), anchor.value, today.value].sort()[1]!;
  void load();
}
function movePeriod(direction: number) {
  if (!canMove(direction)) return;
  anchor.value = shiftUsagePeriod(anchor.value, period.value, direction);
  void load();
}
function notifyLoadFailed() {
  const message = t('statistics.loadFailed');
  if (!toasts.items.some(item => item.message === message)) toasts.push({ message, tone: 'danger' });
}
async function loadIPs(page = 1) {
  ipsRequest?.abort();
  if (!open.value || props.userId === null) { loadingIPs.value = false; return; }
  const current = ipsRequest = new AbortController();
  loadingIPs.value = true;
  try {
    const data = await getStatisticsUserIPs(props.userId, page, current.signal);
    if (!alive || current.signal.aborted || !open.value) return;
    if (data.total > 0 && page > data.total_pages) { void loadIPs(data.total_pages); return; }
    ips.value = data;
  } catch {
    if (alive && !current.signal.aborted && open.value) notifyLoadFailed();
  } finally { if (ipsRequest === current) loadingIPs.value = false; }
}
async function load() {
  hideBarDuration();
  request?.abort(); profile.value = null;
  if (!open.value || props.userId === null) { loading.value = false; return; }
  const current = request = new AbortController();
  loading.value = true;
  try {
    const data = await getStatisticsUserProfile(props.userId, period.value, anchor.value, current.signal);
    if (alive && !current.signal.aborted && open.value) {
      profile.value = data;
      today.value = data.generated_at.slice(0, 10);
      anchor.value = data.anchor;
    }
  } catch {
    if (alive && !current.signal.aborted && open.value) notifyLoadFailed();
  } finally { if (request === current) loading.value = false; }
}
watch(() => [props.modelValue, props.userId, auth.me?.id, auth.canViewStatistics] as const, () => {
  period.value = 'month'; anchor.value = today.value;
  ips.value = null;
  void load(); void loadIPs();
}, { immediate: true });
onBeforeUnmount(() => { alive = false; request?.abort(); ipsRequest?.abort(); });
</script>

<template>
  <BaseDialog v-model="open" :max-width="840" :aria-label="t('statistics.userProfile')">
    <BaseCard class="profileDialog">
      <header><div><h2>{{ profile?.user.username || t('statistics.userProfile') }}</h2>
        <span v-if="profile" class="muted">#{{ profile.user.id }}</span></div>
        <BaseIconButton :aria-label="t('common.close')" :title="t('common.close')" @click="open = false"><AppIcon :icon="XMarkIcon" :size="22" /></BaseIconButton>
      </header>
      <div class="profileBody">
        <div class="periodToolbar">
          <div class="periodSwitch" role="group" :aria-label="t('statistics.periodLabel')">
            <BaseButton v-for="value in periods" :key="value" class="periodButton" :variant="period === value ? 'primary' : 'default'"
              :aria-pressed="period === value" @click="setPeriod(value)">{{ t(`statistics.periods.${value}`) }}</BaseButton>
          </div>
          <div class="periodNavigation">
            <BaseIconButton class="periodArrow" :disabled="!canMove(-1)" :aria-label="t('statistics.previousPeriod')" :title="t('statistics.previousPeriod')" @click="movePeriod(-1)"><AppIcon :icon="ChevronLeftIcon" :size="18" /></BaseIconButton>
            <span class="periodLabel">{{ periodLabel }}</span>
            <BaseIconButton class="periodArrow" :disabled="!canMove(1)" :aria-label="t('statistics.nextPeriod')" :title="t('statistics.nextPeriod')" @click="movePeriod(1)"><AppIcon :icon="ChevronRightIcon" :size="18" /></BaseIconButton>
          </div>
        </div>
        <p v-if="loading" class="empty muted" role="status">{{ t('common.loading') }}</p>
        <div v-else-if="!profile" class="empty"><BaseButton @click="load">{{ t('statistics.retry') }}</BaseButton></div>
        <template v-else>
          <div class="profileSummary">
            <span :class="['presence', { online: profile.user.online }]">{{ t(profile.user.online ? 'statistics.online' : 'statistics.offline') }}</span>
            <span class="muted">{{ t('statistics.lastSeen', { time: formatLocalDateTime(profile.user.last_seen_at) }) }}</span>
            <span class="muted">{{ t('statistics.activeDays', { days: profile.active_days }) }}</span>
          </div>
          <div class="durationGrid">
            <BaseCard v-for="key in durationKeys" :key="key" class="durationCard" :title="t(`statistics.durationHints.${key}`)">
              <span class="muted">{{ t(`statistics.durations.${key}`) }}</span><strong>{{ duration(profile[key]) }}</strong>
            </BaseCard>
          </div>
          <BaseCard class="chartCard">
            <div class="chartHeader"><h3>{{ t('statistics.usageChart') }}</h3>
              <AppIcon v-if="partialHistory" :icon="InformationCircleIcon" :size="16" class="muted" :title="t('statistics.historyAvailable', { date: profile.available_from.slice(0, 10) })" />
            </div>
            <p v-if="!hasUsage" class="empty muted">{{ t('statistics.noUsage') }}</p>
            <template v-else>
              <div class="legend muted"><span class="activeLegend">{{ t('statistics.activeTime') }}</span><span class="playingLegend">{{ t('statistics.playingTime') }}</span></div>
              <div ref="chartPlot" class="chartPlot">
              <div class="chartScroll" tabindex="0" :aria-label="t('statistics.usageChart')" @scroll.passive="chartScrolled"><div class="dailyChart" role="group" :aria-label="t('statistics.usageChart')">
                <div v-for="point in profile.points" :key="point.start_at" class="chartDay" :class="{ unavailable: !point.available }" :aria-label="pointTitle(point)">
                  <div class="bars">
                    <span class="activeBar" role="img" :tabindex="point.active_seconds > 0 ? 0 : undefined" :data-duration="point.active_seconds" :aria-label="`${point.start_at} · ${t('statistics.activeTime')} ${duration(point.active_seconds)}`"
                      :style="{ height: `${point.active_seconds / maxDuration * 100}%` }"
                      @mouseenter="showBarDuration($event.currentTarget, point.active_seconds)" @mouseleave="hideBarDuration"
                      @focus="showBarDuration($event.currentTarget, point.active_seconds)" @blur="hideBarDuration" @pointerdown="showBarDuration($event.currentTarget, point.active_seconds)" />
                    <span class="playingBar" role="img" :tabindex="point.playing_seconds > 0 ? 0 : undefined" :data-duration="point.playing_seconds" :aria-label="`${point.start_at} · ${t('statistics.playingTime')} ${duration(point.playing_seconds)}`"
                      :style="{ height: `${point.playing_seconds / maxDuration * 100}%` }"
                      @mouseenter="showBarDuration($event.currentTarget, point.playing_seconds)" @mouseleave="hideBarDuration"
                      @focus="showBarDuration($event.currentTarget, point.playing_seconds)" @blur="hideBarDuration" @pointerdown="showBarDuration($event.currentTarget, point.playing_seconds)" />
                  </div>
                  <span class="dayLabel muted">{{ usagePointLabel(point.start_at, period, locale) }}</span>
                </div>
              </div></div>
              <div v-if="hoveredBar" ref="barTooltip" class="barTooltip" role="tooltip" :style="{ left: `${hoveredBar.x}px`, top: `${hoveredBar.y}px` }">{{ hoveredBar.text }}</div>
              </div>
            </template>
          </BaseCard>
          <BaseCard class="clientsCard"><div class="chartHeader"><h3>{{ t('statistics.clients') }}</h3>
            <AppIcon v-if="new Date(profile.range_start) < new Date(profile.clients_since)" :icon="InformationCircleIcon" :size="16" class="muted" :title="t('statistics.clientHistoryAvailable', { date: profile.clients_since.slice(0, 10) })" />
            </div>
            <p v-if="!profile.clients.length" class="empty muted">{{ t('statistics.noUsage') }}</p>
            <div v-for="client in profile.clients" :key="`${client.client_type}:${client.platform}:${client.app_version}`" class="clientRow">
              <span>{{ t(`statistics.clientTypes.${client.client_type}`) }} · {{ t(`statistics.platforms.${client.platform}`) }}<span v-if="client.app_version" class="muted"> · v{{ client.app_version }}</span></span>
              <span class="muted">{{ t('statistics.sessions', { count: client.sessions }) }}</span>
            </div>
          </BaseCard>
          <BaseCard class="ipsCard" :aria-busy="loadingIPs">
            <div class="ipHeader"><h3>{{ t('statistics.accessIPs') }}</h3><span class="muted">{{ t('statistics.last30Days') }}</span></div>
            <p v-if="loadingIPs && !ips" class="empty muted" role="status">{{ t('common.loading') }}</p>
            <div v-else-if="!ips" class="empty"><BaseButton @click="loadIPs()">{{ t('statistics.retry') }}</BaseButton></div>
            <p v-else-if="!ips.items.length" class="empty muted">{{ t('statistics.noIPs') }}</p>
            <div v-for="item in ips?.items" :key="item.ip" class="ipRow">
              <code class="ipAddress">{{ item.ip }}</code>
              <div class="ipTime"><span class="muted">{{ t('statistics.firstUsed') }}</span><time :datetime="item.first_seen_at">{{ formatLocalDateTime(item.first_seen_at) }}</time></div>
              <div class="ipTime"><span class="muted">{{ t('statistics.lastUsed') }}</span><time :datetime="item.last_seen_at">{{ formatLocalDateTime(item.last_seen_at) }}</time></div>
            </div>
            <footer v-if="ips && ips.total_pages > 1" class="ipPagination">
              <BaseIconButton :disabled="loadingIPs || ips.page <= 1" :aria-label="t('statistics.previous')" :title="t('statistics.previous')" @click="loadIPs(ips.page - 1)"><AppIcon :icon="ChevronLeftIcon" :size="18" /></BaseIconButton>
              <span class="muted">{{ t('statistics.page', { page: ips.page, pages: ips.total_pages }) }}</span>
              <BaseIconButton :disabled="loadingIPs || ips.page >= ips.total_pages" :aria-label="t('statistics.next')" :title="t('statistics.next')" @click="loadIPs(ips.page + 1)"><AppIcon :icon="ChevronRightIcon" :size="18" /></BaseIconButton>
            </footer>
          </BaseCard>
        </template>
      </div>
    </BaseCard>
  </BaseDialog>
</template>

<style scoped>
.profileDialog { display: flex; flex-direction: column; gap: 16px; max-height: calc(100dvh - 48px); min-width: 0; }
header { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-shrink: 0; }
h2, h3 { margin: 0; font-size: 18px; overflow-wrap: anywhere; } h3 { font-size: 14px; }
.muted { color: var(--c-text-muted); font-size: 12px; }
.profileBody { display: grid; gap: 14px; overflow-y: auto; min-height: 0; min-width: 0; padding: 2px; }
.periodToolbar, .periodSwitch, .periodNavigation, .chartHeader { display: flex; align-items: center; gap: 6px; }
.periodToolbar { justify-content: space-between; flex-wrap: wrap; gap: 10px; }
.periodButton { height: 32px; min-height: 32px; padding: 0 12px; }
.periodArrow { width: 30px; height: 30px; }
.periodLabel { font-size: 13px; text-align: center; }
.profileSummary { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 16px; }
.presence { font-size: 12px; color: var(--c-text-muted); } .presence::before { content: ''; display: inline-block; width: 7px; height: 7px; border-radius: 50%; background: currentColor; margin-right: 6px; }
.presence.online { color: #35a26b; }
.durationGrid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }
.durationCard { display: grid; gap: 8px; padding: 12px; min-width: 0; }
.durationCard strong { font-size: 18px; font-variant-numeric: tabular-nums; }
.chartCard, .clientsCard, .ipsCard { display: grid; gap: 12px; min-width: 0; }
.ipHeader, .ipPagination { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.ipPagination { justify-content: flex-end; }
.ipRow { display: grid; grid-template-columns: minmax(0, 1.2fr) repeat(2, minmax(0, 1fr)); gap: 8px 16px; padding: 10px 0; }
.ipRow + .ipRow { border-top: 1px solid var(--c-border); }
.ipAddress { font-size: 13px; overflow-wrap: anywhere; user-select: text; }
.ipTime { display: grid; gap: 4px; font-size: 12px; overflow-wrap: anywhere; }
.legend { display: flex; gap: 16px; }
.legend span::before { content: ''; display: inline-block; width: 8px; height: 8px; margin-right: 6px; border-radius: 2px; }
.activeLegend::before, .activeBar { background: var(--c-primary); }
.playingLegend::before, .playingBar { background: #35a26b; }
.chartPlot { position: relative; min-width: 0; }
.chartScroll { min-width: 0; overflow-x: auto; padding: 26px 0 4px; }
.chartScroll:focus-visible { outline: 2px solid var(--c-primary); outline-offset: 2px; }
.dailyChart { display: flex; gap: 6px; width: max-content; min-width: 100%; }
.chartDay { flex: 0 0 32px; width: 32px; }
.chartDay.unavailable { opacity: 0.4; }
.bars { height: 120px; display: flex; justify-content: center; gap: 3px; align-items: end; border-bottom: 1px solid var(--c-border); }
.bars span { width: 10px; flex: 0 0 10px; border-radius: 3px 3px 0 0; }
.bars span:focus-visible { outline: 2px solid var(--c-text); outline-offset: 2px; }
.barTooltip { position: absolute; z-index: 2; transform: translate(-50%, -100%); pointer-events: none; width: max-content; max-width: calc(100% - 4px); padding: 4px 7px; border: 1px solid var(--c-border); border-radius: 6px; background: var(--c-surface); color: var(--c-text); font-size: 11px; font-variant-numeric: tabular-nums; white-space: nowrap; box-shadow: 0 2px 8px #0002; }
.dayLabel { display: block; height: 18px; padding-top: 4px; font-size: 10px; white-space: nowrap; text-align: center; }
.clientRow { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px; padding: 8px 0; border-bottom: 1px solid var(--c-border); font-size: 13px; }
.clientRow:last-child { border-bottom: 0; }
.empty { padding: 18px 0; margin: 0; text-align: center; }
@media (max-width: 640px) { .durationGrid { grid-template-columns: repeat(2, minmax(0, 1fr)); } .profileDialog { padding: 14px; } .durationCard strong { font-size: 16px; }
  .ipRow { grid-template-columns: repeat(2, minmax(0, 1fr)); } .ipAddress { grid-column: 1 / -1; }
}
</style>
