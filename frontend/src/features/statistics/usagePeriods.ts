import type { StatisticsPeriod } from '@/infra/api/statistics.api';

export const utcDate = (date: Date) => date.toISOString().slice(0, 10);

export function usagePeriodBounds(anchor: string, period: StatisticsPeriod) {
  const start = new Date(`${anchor}T00:00:00Z`);
  if (period === 'year') start.setUTCMonth(0, 1);
  if (period === 'month') start.setUTCDate(1);
  if (period === 'week') start.setUTCDate(start.getUTCDate() - (start.getUTCDay() + 6) % 7);
  const end = new Date(start);
  if (period === 'year') end.setUTCFullYear(end.getUTCFullYear() + 1);
  else if (period === 'month') end.setUTCMonth(end.getUTCMonth() + 1);
  else end.setUTCDate(end.getUTCDate() + (period === 'week' ? 7 : 1));
  return { start, end };
}

export function shiftUsagePeriod(anchor: string, period: StatisticsPeriod, direction: number) {
  const { start } = usagePeriodBounds(anchor, period);
  if (period === 'year') start.setUTCFullYear(start.getUTCFullYear() + direction);
  else if (period === 'month') start.setUTCMonth(start.getUTCMonth() + direction);
  else start.setUTCDate(start.getUTCDate() + direction * (period === 'week' ? 7 : 1));
  return utcDate(start);
}

export function earliestUsageDate(today: string, period: StatisticsPeriod) {
  const date = new Date(`${today}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - (period === 'day' ? 29 : 365));
  return utcDate(date);
}

export function usagePeriodLabel(anchor: string, period: StatisticsPeriod, locale: string) {
  const { start, end } = usagePeriodBounds(anchor, period);
  const options: Intl.DateTimeFormatOptions = { timeZone: 'UTC', year: 'numeric',
    ...(period !== 'year' ? { month: 'short' as const } : {}),
    ...(period === 'day' || period === 'week' ? { day: 'numeric' as const } : {}),
  };
  const format = new Intl.DateTimeFormat(locale, options);
  return period === 'week' ? `${format.format(start)} – ${format.format(new Date(end.getTime() - 1))}` : format.format(start);
}

export function usagePointLabel(start: string, period: StatisticsPeriod, locale: string) {
  const date = new Date(start);
  if (period === 'day') return String(date.getUTCHours()).padStart(2, '0');
  const options: Intl.DateTimeFormatOptions = { timeZone: 'UTC',
    ...(period === 'year' ? { month: 'short' as const } : { day: 'numeric' as const }),
    ...(period === 'week' ? { month: 'numeric' as const } : {}),
  };
  return new Intl.DateTimeFormat(locale, options).format(date);
}
