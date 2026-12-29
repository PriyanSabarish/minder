/**
 * Pure TypeScript Receipt Book view-model for Insights (zero DOM/browser/CSS imports).
 *
 * Responsibilities:
 * - Scrub Tamil Unicode ([\u0B80-\u0BFF]) and repeated ellipses (... ... -> ...) from all UI strings
 * - Format voice-reschedule ISO timestamps into clean local human time via timeMapping.ts
 * - Coalesce paired voice-excuse snooze+reply events while keeping voice-excuse rows separate
 *   from plain snooze runs so voice notes are never swallowed into "Snoozed N×"
 * - Collapse consecutive plain snoozes for the same task into a single row using the latest timestamp
 * - Filter across All · Voice · Done · Dodged
 * - Compute 3-Stat Pulse, Receipt Book Hero takeaway, and GENTLE safety-floor overrides
 */

import { parseIsoTimestamp } from './ordering';
import {
  addLocalDays,
  formatCalendarDateLabel,
  formatClock12String,
  isSameLocalDate,
  utcMsToLocalParts,
  type LocalDateParts,
} from './timeMapping';
import type {
  ExcuseBucket,
  InsightsSummary,
  OutcomeRecord,
  TaskRecord,
  VoicePackId,
} from './types';

export type InsightsFilter = 'all' | 'voice' | 'done' | 'dodged';
export type ActivityBadgeKind = 'done' | 'moved' | 'dodged' | 'gentle';

export interface ActivityRowViewModel {
  id: string;
  taskId: string;
  title: string;
  detail: string;
  badge: ActivityBadgeKind;
  badgeLabel: string;
  isVoice: boolean;
  createdAt: string;
  snoozeRunCount?: number;
}

export interface InsightsPulseViewModel {
  doneCount: number;
  firstTryCount: number;
  dodgedCount: number;
  firstTryTone: 'mint' | 'muted';
  dodgedTone: 'coral' | 'muted';
}

export interface InsightsHeroViewModel {
  isGentleMode: boolean;
  eyebrow: string;
  takeawayLead: string;
  takeawayTail: string;
  voiceReplies: {
    done: number;
    moved: number;
    excused: number;
    gentle: number;
  };
  topExcuse: string | null;
  mostDodgedTask: {
    title: string;
    snoozeCount: number;
  } | null;
}

export interface InsightsViewModel {
  headerEyebrow: string;
  loggedCountLabel: string;
  isGentleMode: boolean;
  pulse: InsightsPulseViewModel;
  hero: InsightsHeroViewModel;
  allRows: ActivityRowViewModel[];
  filteredRows: ActivityRowViewModel[];
}

export interface BuildInsightsViewModelInput {
  insights: InsightsSummary | null;
  tasks: readonly TaskRecord[];
  voicePackId: VoicePackId;
  nowMs: number;
  tzOffsetMinutes: number;
  filter: InsightsFilter;
}

const TAMIL_SCRIPT_RE = /[\u0B80-\u0BFF]+/g;
const MULTI_ELLIPSIS_RE = /\.\.\.(?:\s*\.\.\.)+/g;
const VOICE_RESCHEDULE_ISO_RE = /^voice_reschedule_(\d{4}-\d{2}-\d{2}T.+)$/;
const LEADING_TRAILING_SEPARATORS_RE = /^[\s·•|:;,\-–—]+|[\s·•|:;,\-–—]+$/g;
const HAS_ALNUM_RE = /[A-Za-z0-9]/;

const FALLBACK_PAST_TITLE = 'Past reminder';
const GENTLE_PAUSE_NOTE = 'Gentle pause · Roasts paused';
const GENTLE_ACTIVE_WINDOW_MS = 24 * 60 * 60 * 1000;
const VOICE_EXCUSE_PAIR_WINDOW_MS = 15_000;

const BUCKET_LABELS: Record<ExcuseBucket, string> = {
  too_much: 'Too much',
  busy: 'Busy right now',
  later: 'Later',
  not_okay: 'Gentle pause',
};

const BADGE_LABELS: Record<ActivityBadgeKind, string> = {
  done: 'Done',
  moved: 'Moved',
  dodged: 'Dodged',
  gentle: 'Gentle',
};

/**
 * Strip Tamil Unicode, collapse repeated ellipses (`... ...` -> `...`),
 * and return `null` when empty or punctuation-only.
 */
export function scrubInsightsText(text: string | null | undefined): string | null {
  if (!text) {
    return null;
  }
  const withoutTamil = text.replace(TAMIL_SCRIPT_RE, ' ');
  const singleEllipsis = withoutTamil.replace(MULTI_ELLIPSIS_RE, '...');
  const collapsed = singleEllipsis
    .replace(/\s+/g, ' ')
    .trim()
    .replace(LEADING_TRAILING_SEPARATORS_RE, '')
    .trim();
  if (!collapsed || !HAS_ALNUM_RE.test(collapsed)) {
    return null;
  }
  return collapsed;
}

/**
 * Extract a valid ISO-8601 reschedule timestamp from `ev.rescheduled_to` or `ev.action_taken`.
 */
export function extractRescheduleIso(ev: OutcomeRecord): string | null {
  if (ev.rescheduled_to && parseIsoTimestamp(ev.rescheduled_to) !== null) {
    return ev.rescheduled_to;
  }
  const action = ev.action_taken?.trim();
  if (!action) {
    return null;
  }
  const match = VOICE_RESCHEDULE_ISO_RE.exec(action);
  if (!match) {
    return null;
  }
  const candidate = match[1].trim();
  return parseIsoTimestamp(candidate) !== null ? candidate : null;
}

/**
 * Format a reschedule ISO timestamp into clean human local time:
 * - Same local day: `Moved to 6:03 PM`
 * - Tomorrow: `Moved to Tomorrow 6:03 PM`
 * - Other day: `Moved to Wed 30 Dec · 6:03 PM`
 */
export function formatRescheduledLocalLabel(
  iso: string,
  nowMs: number,
  tzOffsetMinutes: number,
): string {
  const dueMs = parseIsoTimestamp(iso);
  if (dueMs === null) {
    return 'Rescheduled';
  }
  const dueLocal = utcMsToLocalParts(dueMs, tzOffsetMinutes);
  const nowLocal = utcMsToLocalParts(nowMs, tzOffsetMinutes);
  const todayDate: LocalDateParts = {
    year: nowLocal.year,
    month: nowLocal.month,
    day: nowLocal.day,
  };
  const tomorrowDate = addLocalDays(todayDate, 1);
  const timeStr = formatClock12String(dueLocal.hour12, dueLocal.minute, dueLocal.period, {
    uppercasePeriod: true,
  });

  if (isSameLocalDate(dueLocal, todayDate)) {
    return `Moved to ${timeStr}`;
  }
  if (isSameLocalDate(dueLocal, tomorrowDate)) {
    return `Moved to Tomorrow ${timeStr}`;
  }
  return `Moved to ${formatCalendarDateLabel(dueLocal)} · ${timeStr}`;
}

export function isGentleOutcomeEvent(ev: OutcomeRecord): boolean {
  if (ev.event_type === 'gentle_pivot' || ev.excuse_bucket === 'not_okay') {
    return true;
  }
  return Boolean(
    ev.gentle_mode && (ev.event_type === 'pause' || ev.event_type === 'excuse_reply'),
  );
}

export function isVoiceOutcomeEvent(ev: OutcomeRecord): boolean {
  const action = (ev.action_taken ?? '').trim();
  if (action.startsWith('voice_')) {
    return true;
  }
  return ev.event_type === 'excuse_reply' || ev.event_type === 'gentle_pivot';
}

function isVoiceExcuseCompanionSnooze(ev: OutcomeRecord): boolean {
  const action = (ev.action_taken ?? '').trim();
  return ev.event_type === 'snooze' && action.startsWith('voice_excuse_snooze');
}

function isPlainSnoozeEvent(ev: OutcomeRecord): boolean {
  if (ev.event_type !== 'snooze') {
    return false;
  }
  if (isGentleOutcomeEvent(ev) || isVoiceOutcomeEvent(ev)) {
    return false;
  }
  return true;
}

function resolveEventTitle(
  ev: OutcomeRecord,
  taskTitleMap: ReadonlyMap<string, string>,
): string {
  return (
    scrubInsightsText(ev.task_title) ??
    scrubInsightsText(taskTitleMap.get(ev.task_id)) ??
    FALLBACK_PAST_TITLE
  );
}

function compareLatestTimestamp(aIso: string, bIso: string): number {
  const aMs = parseIsoTimestamp(aIso);
  const bMs = parseIsoTimestamp(bIso);
  if (aMs !== null && bMs !== null) {
    return aMs - bMs;
  }
  return aIso.localeCompare(bIso);
}

function formatSingleRow(
  ev: OutcomeRecord,
  taskTitleMap: ReadonlyMap<string, string>,
  nowMs: number,
  tzOffsetMinutes: number,
): ActivityRowViewModel {
  const title = resolveEventTitle(ev, taskTitleMap);
  const action = (ev.action_taken ?? '').trim();
  const isVoice = isVoiceOutcomeEvent(ev);

  if (isGentleOutcomeEvent(ev)) {
    return {
      id: ev.id,
      taskId: ev.task_id,
      title,
      detail: GENTLE_PAUSE_NOTE,
      badge: 'gentle',
      badgeLabel: BADGE_LABELS.gentle,
      isVoice,
      createdAt: ev.created_at,
    };
  }

  if (ev.event_type === 'done' || ev.event_type === 'step_done') {
    const detail =
      ev.event_type === 'step_done'
        ? 'Finished smallest step'
        : action === 'voice_reply_done'
          ? 'Completed by voice'
          : 'Completed';
    return {
      id: ev.id,
      taskId: ev.task_id,
      title,
      detail,
      badge: 'done',
      badgeLabel: BADGE_LABELS.done,
      isVoice,
      createdAt: ev.created_at,
    };
  }

  if (ev.event_type === 'reschedule') {
    const iso = extractRescheduleIso(ev);
    let detail: string;
    if (iso) {
      detail = formatRescheduledLocalLabel(iso, nowMs, tzOffsetMinutes);
    } else if (action === 'moved_to_tomorrow') {
      detail = 'Moved to tomorrow';
    } else {
      detail =
        scrubInsightsText(ev.note) ??
        scrubInsightsText(ev.excuse_text) ??
        'Rescheduled';
    }
    return {
      id: ev.id,
      taskId: ev.task_id,
      title,
      detail,
      badge: 'moved',
      badgeLabel: BADGE_LABELS.moved,
      isVoice,
      createdAt: ev.created_at,
    };
  }

  if (ev.event_type === 'pause') {
    const detail =
      action === 'muted_from_carousel'
        ? 'Muted · moved to list'
        : scrubInsightsText(ev.note) ?? 'Paused';
    return {
      id: ev.id,
      taskId: ev.task_id,
      title,
      detail,
      badge: 'moved',
      badgeLabel: BADGE_LABELS.moved,
      isVoice,
      createdAt: ev.created_at,
    };
  }

  // Dodged: voice excuse reply or plain snooze
  const cleanedNote =
    scrubInsightsText(ev.note) ?? scrubInsightsText(ev.excuse_text);
  let detail: string;
  if (ev.event_type === 'snooze') {
    if (cleanedNote && isVoice) {
      detail = cleanedNote;
    } else if (action === 'silent_snooze_15m') {
      detail = 'Snoozed +15m';
    } else {
      detail = 'Snoozed';
    }
  } else {
    const bucketFallback = ev.excuse_bucket ? BUCKET_LABELS[ev.excuse_bucket] : null;
    detail = cleanedNote ?? bucketFallback ?? 'Voice excuse logged';
  }

  return {
    id: ev.id,
    taskId: ev.task_id,
    title,
    detail,
    badge: 'dodged',
    badgeLabel: BADGE_LABELS.dodged,
    isVoice,
    createdAt: ev.created_at,
  };
}

/**
 * Build display-ready Activity Feed rows:
 * 1. Coalesce paired `voice_excuse_logged` + `voice_excuse_snooze_*` events for the same task
 *    into a single voice-excuse row (preserving voice notes and latest timestamp).
 * 2. Collapse consecutive plain snoozes for the same task into `Snoozed N×` using the latest
 *    timestamp in the run, without ever swallowing adjacent voice-excuse rows.
 */
export function buildActivityRows(
  events: readonly OutcomeRecord[],
  taskTitleMap: ReadonlyMap<string, string>,
  nowMs: number,
  tzOffsetMinutes: number,
): ActivityRowViewModel[] {
  // Step 1: Drop companion `voice_excuse_snooze_*` when paired with `voice_excuse_logged`
  // for the same task within 15s, keeping the latest created_at on the voice-excuse row.
  const pairedIndicesToSkip = new Set<number>();
  const latestOverride = new Map<number, string>();

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (ev.event_type !== 'excuse_reply' || ev.action_taken !== 'voice_excuse_logged') {
      continue;
    }
    const evMs = parseIsoTimestamp(ev.created_at);
    for (let j = Math.max(0, i - 2); j <= Math.min(events.length - 1, i + 2); j += 1) {
      if (j === i || pairedIndicesToSkip.has(j)) {
        continue;
      }
      const neighbor = events[j];
      if (
        neighbor.task_id === ev.task_id &&
        isVoiceExcuseCompanionSnooze(neighbor)
      ) {
        const nMs = parseIsoTimestamp(neighbor.created_at);
        const withinWindow =
          evMs === null ||
          nMs === null ||
          Math.abs(evMs - nMs) <= VOICE_EXCUSE_PAIR_WINDOW_MS;
        if (withinWindow) {
          pairedIndicesToSkip.add(j);
          if (compareLatestTimestamp(neighbor.created_at, ev.created_at) > 0) {
            latestOverride.set(i, neighbor.created_at);
          }
          break;
        }
      }
    }
  }

  // Step 2: Collapse consecutive plain snoozes for the same task while keeping voice rows distinct
  const rows: ActivityRowViewModel[] = [];
  let idx = 0;
  while (idx < events.length) {
    if (pairedIndicesToSkip.has(idx)) {
      idx += 1;
      continue;
    }

    const current = events[idx];
    if (!isPlainSnoozeEvent(current)) {
      const overrideTs = latestOverride.get(idx);
      const effective = overrideTs
        ? { ...current, created_at: overrideTs }
        : current;
      rows.push(formatSingleRow(effective, taskTitleMap, nowMs, tzOffsetMinutes));
      idx += 1;
      continue;
    }

    // Collect contiguous plain-snooze run for the same task
    const run: OutcomeRecord[] = [current];
    let scan = idx + 1;
    while (scan < events.length) {
      if (pairedIndicesToSkip.has(scan)) {
        scan += 1;
        continue;
      }
      const next = events[scan];
      if (isPlainSnoozeEvent(next) && next.task_id === current.task_id) {
        run.push(next);
        scan += 1;
      } else {
        break;
      }
    }

    // Pick the event with the latest timestamp in the collapsed run
    let latestEvent = run[0];
    for (let k = 1; k < run.length; k += 1) {
      if (compareLatestTimestamp(run[k].created_at, latestEvent.created_at) > 0) {
        latestEvent = run[k];
      }
    }

    const row = formatSingleRow(latestEvent, taskTitleMap, nowMs, tzOffsetMinutes);
    if (run.length > 1) {
      rows.push({
        ...row,
        detail: `Snoozed ${run.length}×`,
        snoozeRunCount: run.length,
      });
    } else {
      rows.push(row);
    }

    idx = scan;
  }

  return rows;
}

export function filterActivityRows(
  rows: readonly ActivityRowViewModel[],
  filter: InsightsFilter,
): ActivityRowViewModel[] {
  if (filter === 'all') {
    return [...rows];
  }
  if (filter === 'voice') {
    return rows.filter((row) => row.isVoice);
  }
  if (filter === 'done') {
    return rows.filter((row) => row.badge === 'done');
  }
  return rows.filter((row) => row.badge === 'dodged');
}

function hasRecentGentleEventWithin24h(
  events: readonly OutcomeRecord[],
  nowMs: number,
): boolean {
  for (const ev of events) {
    if (!isGentleOutcomeEvent(ev)) {
      continue;
    }
    const evMs = parseIsoTimestamp(ev.created_at);
    if (evMs === null) {
      continue;
    }
    const ageMs = nowMs - evMs;
    if (ageMs >= -5 * 60_000 && ageMs <= GENTLE_ACTIVE_WINDOW_MS) {
      return true;
    }
  }
  return false;
}

export function buildInsightsViewModel(
  input: BuildInsightsViewModelInput,
): InsightsViewModel {
  const { insights, tasks, voicePackId, nowMs, tzOffsetMinutes, filter } = input;

  const taskTitleMap = new Map<string, string>();
  for (const task of tasks) {
    taskTitleMap.set(task.id, task.title);
  }

  const rawEvents = insights?.recent_events ?? [];
  const allRows = buildActivityRows(rawEvents, taskTitleMap, nowMs, tzOffsetMinutes);
  const filteredRows = filterActivityRows(allRows, filter);

  // Scoped GENTLE check: gentle_only pack OR active open/paused gentle card OR gentle log within 24h
  const hasActiveGentleTask = tasks.some(
    (t) =>
      (t.status === 'open' || t.status === 'paused') &&
      t.carousel_state === 'gentle',
  );
  const recentGentleActive =
    typeof insights?.gentle_active === 'boolean'
      ? insights.gentle_active
      : hasRecentGentleEventWithin24h(rawEvents, nowMs);
  const isGentleMode =
    voicePackId === 'gentle_only' || hasActiveGentleTask || recentGentleActive;

  // 3-Stat Pulse (cohort-consistent: firstTryCount <= doneCount)
  const completedTasks = tasks.filter((t) => t.status === 'done');
  const doneCount = insights?.done_count ?? insights?.done_tasks ?? completedTasks.length;
  const rawFirstTry =
    insights?.first_try_count ??
    completedTasks.filter((t) => t.snooze_count === 0).length;
  const firstTryCount = Math.max(0, Math.min(doneCount, rawFirstTry));
  const dodgedCount = insights?.snooze_count ?? insights?.total_snoozes ?? 0;

  const pulse: InsightsPulseViewModel = {
    doneCount,
    firstTryCount,
    dodgedCount,
    firstTryTone: firstTryCount > 0 ? 'mint' : 'muted',
    dodgedTone: dodgedCount > 0 && !isGentleMode ? 'coral' : 'muted',
  };

  // Voice replies breakdown
  const vr = insights?.voice_replies;
  const voiceReplies = {
    done: vr?.done ?? 0,
    moved: vr?.rescheduled ?? 0,
    excused: vr?.excused ?? 0,
    gentle: vr?.gentle ?? 0,
  };
  const voiceActionTotal =
    voiceReplies.done + voiceReplies.moved + voiceReplies.excused;

  // Repeat Excuse & Most Dodged (strictly hidden in GENTLE mode)
  const topExcuse = isGentleMode
    ? null
    : scrubInsightsText(insights?.top_excuse);

  const rawMostDodged = insights?.most_dodged_task;
  const mostDodgedTask =
    isGentleMode || !rawMostDodged || rawMostDodged.snooze_count <= 0
      ? null
      : {
          title: scrubInsightsText(rawMostDodged.title) ?? FALLBACK_PAST_TITLE,
          snoozeCount: rawMostDodged.snooze_count,
        };

  // Crisp 1-line instant Receipt Book takeaway
  let takeawayLead: string;
  let takeawayTail: string;
  if (isGentleMode) {
    takeawayLead = 'Roasts are paused.';
    takeawayTail = ' Moving at your pace today.';
  } else if (doneCount > 0 && firstTryCount === doneCount && dodgedCount === 0) {
    takeawayLead = 'Clean sweep so far.';
    takeawayTail = ' Every win landed first try.';
  } else if (mostDodgedTask && mostDodgedTask.snoozeCount >= 3) {
    takeawayLead = 'One task keeps slipping.';
    takeawayTail = ' Clear it to break the loop.';
  } else if (voiceActionTotal > 0 && doneCount > 0) {
    takeawayLead = 'One-turn voice replies work.';
    takeawayTail = ' Keep answering when nudged.';
  } else if (voiceActionTotal > 0) {
    takeawayLead = 'Receipts are on record.';
    takeawayTail = ' Turn the next reply into a win.';
  } else if (doneCount > 0) {
    takeawayLead = 'Steady wins logged.';
    takeawayTail = ' Keep the first-try streak going.';
  } else if (dodgedCount > 0) {
    takeawayLead = 'Snoozes are stacking up.';
    takeawayTail = ' Pick one small win next.';
  } else {
    takeawayLead = 'Receipt book is clear.';
    takeawayTail = ' Answer a nudge or tick a task.';
  }

  const loggedCount = allRows.length;
  const loggedCountLabel = `${loggedCount} ${loggedCount === 1 ? 'entry' : 'entries'}`;

  return {
    headerEyebrow: isGentleMode ? 'Gentle Pace · Live' : 'Receipt Book · Live',
    loggedCountLabel,
    isGentleMode,
    pulse,
    hero: {
      isGentleMode,
      eyebrow: isGentleMode ? 'Gentle Mode' : 'Receipt Book',
      takeawayLead,
      takeawayTail,
      voiceReplies,
      topExcuse,
      mostDodgedTask,
    },
    allRows,
    filteredRows,
  };
}
