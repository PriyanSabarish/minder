/**
 * Pure TypeScript timezone-aware date & time mapping utilities (zero DOM/browser/CSS/fetch imports).
 *
 * SIGN CONVENTION (LOCKED):
 * `tzOffsetMinutes` is ALWAYS minutes EAST of UTC (matching ISO-8601 sign convention,
 * i.e. `-new Date().getTimezoneOffset()`):
 *   - AEDT (+11:00) => +660
 *   - IST  (+05:30) => +330
 *   - UTC  (+00:00) =>    0
 *   - EST  (-05:00) => -300
 *
 * All calendar arithmetic shifts epoch ms by `+ tzOffsetMinutes * 60_000` and reads UTC
 * getters so outputs are 100% deterministic regardless of the host machine's timezone.
 */

import { parseIsoTimestamp } from './ordering';

export type Meridiem = 'AM' | 'PM';
export type TimeOfDayBucket = 'morning' | 'afternoon' | 'evening' | 'late_night';

export interface LocalDateParts {
  year: number;
  month: number; // 1..12
  day: number; // 1..31
}

export interface LocalDateTimeParts extends LocalDateParts {
  hour12: number; // 1..12
  minute: number; // 0..59
  period: Meridiem;
  second?: number;
}

export interface FirstNudgeResult extends LocalDateTimeParts {
  iso: string;
  clockLabel: string; // e.g. "11:15 pm"
  dayPrefix: string | null; // e.g. "Prev day" when wrapped across midnight
  wrappedPrevDay: boolean;
}

export interface FormattedDueLabel {
  label: string;
  isOverdue: boolean;
  isImminent: boolean;
  overdueMinutes: number;
  hoursUntilDue: number | null;
}

const WEEKDAYS_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const MONTHS_SHORT = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

function pad2(n: number): string {
  return String(Math.floor(Math.abs(n))).padStart(2, '0');
}

/**
 * Format east-of-UTC offset minutes into an ISO-8601 offset suffix (`+11:00`, `+05:30`, `-05:00`).
 */
export function formatTimezoneOffset(tzOffsetMinutes: number): string {
  const rounded = Math.trunc(tzOffsetMinutes);
  const sign = rounded >= 0 ? '+' : '-';
  const abs = Math.abs(rounded);
  const hh = Math.floor(abs / 60);
  const mm = abs % 60;
  return `${sign}${pad2(hh)}:${pad2(mm)}`;
}

/**
 * Convert 12-hour clock (`1..12` + `AM`/`PM`) to 24-hour (`0..23`):
 *   12 AM -> 0, 1 AM -> 1, ..., 11 AM -> 11, 12 PM -> 12, 1 PM -> 13, ..., 11 PM -> 23.
 */
export function to24Hour(hour12: number, period: Meridiem): number {
  const clamped = Math.max(1, Math.min(12, Math.trunc(hour12)));
  if (period === 'AM') {
    return clamped === 12 ? 0 : clamped;
  }
  return clamped === 12 ? 12 : clamped + 12;
}

/**
 * Convert 24-hour clock (`0..23`) to 12-hour (`1..12` + `AM`/`PM`).
 */
export function from24Hour(hour24: number): { hour12: number; period: Meridiem } {
  const norm = ((Math.trunc(hour24) % 24) + 24) % 24;
  return {
    hour12: norm % 12 || 12,
    period: norm < 12 ? 'AM' : 'PM',
  };
}

/**
 * Convert local wall-clock parts + east-of-UTC `tzOffsetMinutes` to UTC epoch ms.
 */
export function localPartsToUtcMs(
  parts: LocalDateTimeParts,
  tzOffsetMinutes: number,
): number {
  const hour24 = to24Hour(parts.hour12, parts.period);
  const minute = Math.max(0, Math.min(59, Math.trunc(parts.minute)));
  const second = Math.max(0, Math.min(59, Math.trunc(parts.second ?? 0)));
  return (
    Date.UTC(parts.year, parts.month - 1, parts.day, hour24, minute, second) -
    tzOffsetMinutes * MS_PER_MINUTE
  );
}

/**
 * Convert UTC epoch ms + east-of-UTC `tzOffsetMinutes` to local wall-clock parts.
 */
export function utcMsToLocalParts(
  utcMs: number,
  tzOffsetMinutes: number,
): LocalDateTimeParts & { weekdayIndex: number; hour24: number } {
  const shifted = new Date(utcMs + tzOffsetMinutes * MS_PER_MINUTE);
  const hour24 = shifted.getUTCHours();
  const { hour12, period } = from24Hour(hour24);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour12,
    hour24,
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
    period,
    weekdayIndex: shifted.getUTCDay(),
  };
}

/**
 * Build a timezone-aware local ISO-8601 timestamp (e.g. `2026-12-29T00:20:00+11:00`).
 * Never strips offset or forces `Z` when a local `tzOffsetMinutes` is provided.
 */
export function buildLocalIso(
  parts: LocalDateTimeParts,
  tzOffsetMinutes: number,
): string {
  const hour24 = to24Hour(parts.hour12, parts.period);
  const minute = Math.max(0, Math.min(59, Math.trunc(parts.minute)));
  const second = Math.max(0, Math.min(59, Math.trunc(parts.second ?? 0)));
  const offsetStr = formatTimezoneOffset(tzOffsetMinutes);
  return (
    `${String(parts.year).padStart(4, '0')}-${pad2(parts.month)}-${pad2(parts.day)}` +
    `T${pad2(hour24)}:${pad2(minute)}:${pad2(second)}${offsetStr}`
  );
}

/**
 * Build a local timezone-aware ISO-8601 string directly from UTC epoch ms + `tzOffsetMinutes`.
 */
export function formatUtcMsAsLocalIso(
  utcMs: number,
  tzOffsetMinutes: number,
): string {
  const parts = utcMsToLocalParts(utcMs, tzOffsetMinutes);
  return buildLocalIso(parts, tzOffsetMinutes);
}

/**
 * Add whole calendar days to a LocalDateParts value cleanly across month/year boundaries.
 */
export function addLocalDays(date: LocalDateParts, deltaDays: number): LocalDateParts {
  const shifted = new Date(Date.UTC(date.year, date.month - 1, date.day + deltaDays));
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  };
}

/**
 * Format `LocalDateParts` as `YYYY-MM-DD` for HTML `<input type="date">`.
 */
export function formatDateInputValue(date: LocalDateParts): string {
  return `${String(date.year).padStart(4, '0')}-${pad2(date.month)}-${pad2(date.day)}`;
}

/**
 * Parse `YYYY-MM-DD` string into `LocalDateParts`, returning null if invalid.
 */
export function parseDateInputValue(value: string): LocalDateParts | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

export function isSameLocalDate(a: LocalDateParts, b: LocalDateParts): boolean {
  return a.year === b.year && a.month === b.month && a.day === b.day;
}

/**
 * Compute initial Add Reminder picker date/time:
 * next clean 5-minute mark at least +15 minutes from `nowMs` (rolls onto tomorrow cleanly past 23:45).
 */
export function computeDefaultPickerTime(
  nowMs: number,
  tzOffsetMinutes: number,
): LocalDateTimeParts {
  const targetMs = nowMs + 15 * MS_PER_MINUTE;
  const fiveMinMs = 5 * MS_PER_MINUTE;
  const snappedMs = Math.ceil(targetMs / fiveMinMs) * fiveMinMs;
  const local = utcMsToLocalParts(snappedMs, tzOffsetMinutes);
  return {
    year: local.year,
    month: local.month,
    day: local.day,
    hour12: local.hour12,
    minute: local.minute,
    period: local.period,
    second: 0,
  };
}

/**
 * Format 12-hour wall-clock time string (`8:15 pm`, `12:00 am`).
 */
export function formatClock12String(
  hour12: number,
  minute: number,
  period: Meridiem,
  options?: { trimZeroMinutes?: boolean; uppercasePeriod?: boolean },
): string {
  const suffix = options?.uppercasePeriod ? period : period.toLowerCase();
  const min = Math.max(0, Math.min(59, Math.trunc(minute)));
  if (options?.trimZeroMinutes && min === 0) {
    return `${hour12} ${suffix}`;
  }
  return `${hour12}:${pad2(min)} ${suffix}`;
}

/**
 * Compute First Nudge timestamp by subtracting `offsetMinutes` from `target`,
 * preserving calendar wrap-around across midnight (e.g. 12:15 AM - 60m => Prev day 11:15 pm).
 */
export function computeFirstNudgeTime(
  target: LocalDateTimeParts,
  offsetMinutes: number,
  tzOffsetMinutes: number,
): FirstNudgeResult {
  const targetUtcMs = localPartsToUtcMs(target, tzOffsetMinutes);
  const nudgeUtcMs = targetUtcMs - Math.max(0, Math.trunc(offsetMinutes)) * MS_PER_MINUTE;
  const nudgeLocal = utcMsToLocalParts(nudgeUtcMs, tzOffsetMinutes);
  const wrappedPrevDay = !isSameLocalDate(nudgeLocal, target);
  const clockLabel = formatClock12String(
    nudgeLocal.hour12,
    nudgeLocal.minute,
    nudgeLocal.period,
  );
  const weekday = WEEKDAYS_SHORT[nudgeLocal.weekdayIndex];
  return {
    year: nudgeLocal.year,
    month: nudgeLocal.month,
    day: nudgeLocal.day,
    hour12: nudgeLocal.hour12,
    minute: nudgeLocal.minute,
    period: nudgeLocal.period,
    second: 0,
    iso: buildLocalIso(nudgeLocal, tzOffsetMinutes),
    clockLabel,
    dayPrefix: wrappedPrevDay ? `${weekday} (prev day)` : null,
    wrappedPrevDay,
  };
}

export function computeHoursUntilDue(
  dueIso: string | null | undefined,
  nowMs: number,
): number | null {
  const dueMs = parseIsoTimestamp(dueIso);
  if (dueMs === null) {
    return null;
  }
  return (dueMs - nowMs) / MS_PER_HOUR;
}

export function isDueOverdue(
  dueIso: string | null | undefined,
  nowMs: number,
): boolean {
  const dueMs = parseIsoTimestamp(dueIso);
  return dueMs !== null && dueMs < nowMs;
}

/**
 * Format a task's ISO `due_at` dynamically against live `nowMs` and `tzOffsetMinutes`.
 * - Overdue < 60m: `12m overdue` (or `Just overdue` if < 1m)
 * - Overdue 1h..23h (same day or < 24h): `2h overdue` (or `Yesterday 8:00 pm` if yesterday & >= 6h)
 * - Overdue yesterday: `Yesterday 8:00 pm`; older: `2d overdue`
 * - Upcoming today within 60m: `In 18m · 8:15 pm` (or compact `8:15 pm` when `compact=true`)
 * - Upcoming today > 60m: `8:15 pm`
 * - Tomorrow: `Tomorrow 9:00 am`
 * - Future: `Wed 30 Dec · 5:00 pm`
 */
export function formatDueLabel(
  dueIso: string | null | undefined,
  nowMs: number,
  tzOffsetMinutes: number,
  options?: { compact?: boolean },
): FormattedDueLabel {
  const dueMs = parseIsoTimestamp(dueIso);
  if (dueMs === null) {
    return {
      label: 'No time',
      isOverdue: false,
      isImminent: false,
      overdueMinutes: 0,
      hoursUntilDue: null,
    };
  }

  const diffMs = dueMs - nowMs;
  const hoursUntilDue = diffMs / MS_PER_HOUR;
  const dueLocal = utcMsToLocalParts(dueMs, tzOffsetMinutes);
  const nowLocal = utcMsToLocalParts(nowMs, tzOffsetMinutes);
  const timeStr = formatClock12String(dueLocal.hour12, dueLocal.minute, dueLocal.period);

  const todayDate: LocalDateParts = {
    year: nowLocal.year,
    month: nowLocal.month,
    day: nowLocal.day,
  };
  const yesterdayDate = addLocalDays(todayDate, -1);
  const tomorrowDate = addLocalDays(todayDate, 1);

  if (diffMs < 0) {
    const overdueMs = -diffMs;
    const overdueMinutes = Math.max(1, Math.floor(overdueMs / MS_PER_MINUTE));
    const overdueHours = Math.floor(overdueMs / MS_PER_HOUR);
    const overdueDays = Math.floor(overdueMs / MS_PER_DAY);

    let label: string;
    if (overdueMs < MS_PER_MINUTE) {
      label = 'Just overdue';
    } else if (overdueMinutes < 60) {
      label = `${overdueMinutes}m overdue`;
    } else if (isSameLocalDate(dueLocal, yesterdayDate) && overdueHours >= 6) {
      label = `Yesterday ${timeStr}`;
    } else if (overdueHours < 24) {
      label = `${overdueHours}h overdue`;
    } else if (isSameLocalDate(dueLocal, yesterdayDate)) {
      label = `Yesterday ${timeStr}`;
    } else {
      label = `${Math.max(1, overdueDays)}d overdue`;
    }

    return {
      label,
      isOverdue: true,
      isImminent: false,
      overdueMinutes,
      hoursUntilDue,
    };
  }

  const minsUntil = Math.ceil(diffMs / MS_PER_MINUTE);
  if (isSameLocalDate(dueLocal, todayDate)) {
    const isImminent = minsUntil <= 60;
    const label =
      isImminent && !options?.compact
        ? `In ${Math.max(1, minsUntil)}m · ${timeStr}`
        : timeStr;
    return {
      label,
      isOverdue: false,
      isImminent,
      overdueMinutes: 0,
      hoursUntilDue,
    };
  }

  if (isSameLocalDate(dueLocal, tomorrowDate)) {
    return {
      label: `Tomorrow ${timeStr}`,
      isOverdue: false,
      isImminent: minsUntil <= 60,
      overdueMinutes: 0,
      hoursUntilDue,
    };
  }

  const weekday = WEEKDAYS_SHORT[dueLocal.weekdayIndex];
  const month = MONTHS_SHORT[dueLocal.month - 1];
  return {
    label: `${weekday} ${dueLocal.day} ${month} · ${timeStr}`,
    isOverdue: false,
    isImminent: false,
    overdueMinutes: 0,
    hoursUntilDue,
  };
}

export interface FormattedLateLabel {
  label: string;
  isOverdue: boolean;
}

/**
 * Format compact Phantom Card timing label strictly from `due_at` vs `nowMs`
 * (independent of `snooze_count`):
 * - Overdue >= 24h: `2d late` (`isOverdue: true`)
 * - Overdue 1..23h: `2h late` (`isOverdue: true`)
 * - Overdue 1..59m: `35m late` (`isOverdue: true`)
 * - Overdue < 1m, `diffMs === 0`, or < 1m remaining: `Due now` (`isOverdue: false`, neutral gray)
 * - Upcoming with `ceil(diffMs / 60s) < 60`: `in 8m` (`isOverdue: false`)
 * - Upcoming with `ceil(diffMs / 60s) >= 60`: `in 1h` (`isOverdue: false`, never `in 60m`)
 */
export function formatLateLabel(
  dueIso: string | null | undefined,
  nowMs: number,
): FormattedLateLabel {
  const dueMs = parseIsoTimestamp(dueIso);
  if (dueMs === null) {
    return { label: 'Due now', isOverdue: false };
  }

  const diffMs = dueMs - nowMs;
  if (diffMs < 0) {
    const overdueMs = -diffMs;
    if (overdueMs < MS_PER_MINUTE) {
      return { label: 'Due now', isOverdue: false };
    }
    const overdueMinutes = Math.floor(overdueMs / MS_PER_MINUTE);
    if (overdueMinutes < 60) {
      return { label: `${overdueMinutes}m late`, isOverdue: true };
    }
    const overdueHours = Math.floor(overdueMs / MS_PER_HOUR);
    if (overdueHours < 24) {
      return { label: `${overdueHours}h late`, isOverdue: true };
    }
    const overdueDays = Math.max(1, Math.floor(overdueMs / MS_PER_DAY));
    return { label: `${overdueDays}d late`, isOverdue: true };
  }

  if (diffMs === 0 || diffMs < MS_PER_MINUTE) {
    return { label: 'Due now', isOverdue: false };
  }

  const mins = Math.ceil(diffMs / MS_PER_MINUTE);
  if (mins < 60) {
    return { label: `in ${mins}m`, isOverdue: false };
  }

  const hours = Math.max(1, Math.round(mins / 60));
  return { label: `in ${hours}h`, isOverdue: false };
}

/**
 * Format Today header date (e.g. `Tue 29 Dec`).
 */
export function formatHeaderDate(nowMs: number, tzOffsetMinutes: number): string {
  const local = utcMsToLocalParts(nowMs, tzOffsetMinutes);
  return `${WEEKDAYS_SHORT[local.weekdayIndex]} ${local.day} ${MONTHS_SHORT[local.month - 1]}`;
}

/**
 * Format LocalDateParts as short human date (e.g. `Tue 29 Dec`).
 */
export function formatCalendarDateLabel(date: LocalDateParts): string {
  const d = new Date(Date.UTC(date.year, date.month - 1, date.day));
  const weekday = WEEKDAYS_SHORT[d.getUTCDay()];
  const month = MONTHS_SHORT[date.month - 1];
  return `${weekday} ${date.day} ${month}`;
}

/**
 * Format 24-hour clock string (`00:22`) for `All clear · HH:MM`.
 */
export function formatClock24(nowMs: number, tzOffsetMinutes: number): string {
  const local = utcMsToLocalParts(nowMs, tzOffsetMinutes);
  return `${pad2(local.hour24)}:${pad2(local.minute)}`;
}

/**
 * Format 12-hour live clock readout (`12:22 am`) for late-night greeting.
 */
export function formatClock12Live(nowMs: number, tzOffsetMinutes: number): string {
  const local = utcMsToLocalParts(nowMs, tzOffsetMinutes);
  return formatClock12String(local.hour12, local.minute, local.period);
}

/**
 * Classify local wall-clock hour into Morning / Afternoon / Evening / Late Night.
 * - 05:00..11:59 -> morning
 * - 12:00..16:59 -> afternoon
 * - 17:00..21:59 -> evening
 * - 22:00..04:59 -> late_night
 */
export function getTimeOfDayBucket(
  nowMs: number,
  tzOffsetMinutes: number,
): TimeOfDayBucket {
  const { hour24 } = utcMsToLocalParts(nowMs, tzOffsetMinutes);
  if (hour24 >= 5 && hour24 < 12) {
    return 'morning';
  }
  if (hour24 >= 12 && hour24 < 17) {
    return 'afternoon';
  }
  if (hour24 >= 17 && hour24 < 22) {
    return 'evening';
  }
  return 'late_night';
}
