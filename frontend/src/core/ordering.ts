/**
 * Section 6 5-tier priority ordering (pure TypeScript).
 * Mirrors backend/app/services/store.py (`classify_task_tier` & `sort_tasks_by_priority`).
 */

import type { TaskRecord, TaskStatus } from './types';

export type PriorityTier = 0 | 1 | 2 | 3 | 4;

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;
const MAX_TIMESTAMP_MS = Date.UTC(9999, 11, 31, 23, 59, 59);

/**
 * Upcoming untouched tasks (`snooze_count === 0`) within this window before `due_at`
 * automatically surface into the Phantom Card carousel (behind pinned & overdue cards).
 * Already-snoozed tasks (`snooze_count > 0`) stay gated on `due_at <= nowMs` so tapping
 * `+15m` exits the carousel cleanly without boomeranging back.
 */
export const IMMINENT_CAROUSEL_WINDOW_MS = 15 * 60 * 1000;

const STATUS_RANK: Record<TaskStatus, number> = {
  open: 0,
  paused: 1,
  done: 2,
};

export function parseIsoTimestamp(value: string | null | undefined): number | null {
  if (!value) {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  const hasZone = /(?:Z|[+-]\d{2}:\d{2})$/i.test(trimmed);
  const normalized = hasZone ? trimmed : `${trimmed}Z`;
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? null : ms;
}

function resolveNowMs(now?: number | Date): number {
  if (typeof now === 'number') {
    return now;
  }
  if (now instanceof Date) {
    return now.getTime();
  }
  return Date.now();
}

/**
 * Return Section 6 priority tier (0 = Carousel .. 4 = Everything else):
 *  0: Open, non-muted, non-gentle-dismissed AND currently due/overdue (due_at <= nowMs)
 *  1: Important and due within 24h
 *  2: Important, due later (or no due_at)
 *  3: Not important, due within 24h
 *  4: Everything else
 *
 * Rescheduled tasks with a future due_at leave Tier 0 immediately even when
 * snooze_count >= 3, retaining their snooze count/dots in their group below
 * until the live clock reaches due_at again.
 */
export function classifyTaskTier(
  task: TaskRecord,
  now?: number | Date,
): PriorityTier {
  const nowMs = resolveNowMs(now);
  const dueMs = parseIsoTimestamp(task.due_at);
  const isDueNow = dueMs !== null && dueMs <= nowMs;
  const isCarouselExcluded =
    task.status !== 'open' ||
    task.carousel_state === 'muted' ||
    task.carousel_state === 'gentle';

  if (!isCarouselExcluded && isDueNow) {
    return 0;
  }

  const within24h = dueMs !== null && dueMs <= nowMs + TWENTY_FOUR_HOURS_MS;
  if (task.important && within24h) {
    return 1;
  }
  if (task.important) {
    return 2;
  }
  if (within24h) {
    return 3;
  }
  return 4;
}

/**
 * Timezone-safe nudge window check matching backend/app/services/push_scheduler.py.
 * Only subtracts `first_nudge_minutes` when `snooze_count === 0` so snoozing `+15m`
 * on a task with a 15m/30m lead time never immediately boomerangs back.
 */
export function isTaskNudgeWindowReached(
  task: TaskRecord,
  now?: number | Date,
): boolean {
  const dueMs = parseIsoTimestamp(task.due_at);
  if (dueMs === null) {
    return false;
  }
  const effectiveLeadMinutes =
    task.snooze_count === 0 ? Math.max(0, task.first_nudge_minutes ?? 0) : 0;
  const triggerMs = dueMs - effectiveLeadMinutes * 60_000;
  return triggerMs <= resolveNowMs(now);
}

/**
 * Sort tasks using exact backend/app/services/store.py rules:
 * - Status order: open < paused < done
 * - Tier 0..4
 * - Tier 0 (Carousel): highest snooze_count first, then soonest due_at (nulls last), then created_at
 * - Tiers 1..4 (Lists): soonest due_at first (nulls last), snoozed before untouched, higher snooze_count first, then created_at
 */
export function sortTasksByPriority(
  tasks: readonly TaskRecord[],
  now?: number | Date,
): TaskRecord[] {
  const nowMs = resolveNowMs(now);
  return [...tasks].sort((a, b) => {
    const statusDiff = (STATUS_RANK[a.status] ?? 2) - (STATUS_RANK[b.status] ?? 2);
    if (statusDiff !== 0) {
      return statusDiff;
    }

    const tierA = classifyTaskTier(a, nowMs);
    const tierB = classifyTaskTier(b, nowMs);
    if (tierA !== tierB) {
      return tierA - tierB;
    }

    const dueA = parseIsoTimestamp(a.due_at) ?? MAX_TIMESTAMP_MS;
    const dueB = parseIsoTimestamp(b.due_at) ?? MAX_TIMESTAMP_MS;

    if (tierA === 0) {
      if (a.snooze_count !== b.snooze_count) {
        return b.snooze_count - a.snooze_count;
      }
      if (dueA !== dueB) {
        return dueA - dueB;
      }
      return a.created_at.localeCompare(b.created_at);
    }

    if (dueA !== dueB) {
      return dueA - dueB;
    }

    const untouchedA = a.snooze_count > 0 ? 0 : 1;
    const untouchedB = b.snooze_count > 0 ? 0 : 1;
    if (untouchedA !== untouchedB) {
      return untouchedA - untouchedB;
    }

    if (a.snooze_count !== b.snooze_count) {
      return b.snooze_count - a.snooze_count;
    }

    return a.created_at.localeCompare(b.created_at);
  });
}

/**
 * Return true if an open, unmuted, non-gentle-dismissed, untouched (`snooze_count === 0`)
 * task is nearing its due time within `windowMs` (default 15 minutes).
 */
export function isImminentCarouselCandidate(
  task: TaskRecord,
  now?: number | Date,
  windowMs: number = IMMINENT_CAROUSEL_WINDOW_MS,
): boolean {
  if (
    task.status !== 'open' ||
    task.carousel_state === 'muted' ||
    task.carousel_state === 'gentle' ||
    task.snooze_count !== 0
  ) {
    return false;
  }
  const dueMs = parseIsoTimestamp(task.due_at);
  if (dueMs === null) {
    return false;
  }
  const nowMs = resolveNowMs(now);
  const diffMs = dueMs - nowMs;
  return diffMs > 0 && diffMs <= windowMs;
}

export function isCarouselCandidate(
  task: TaskRecord,
  now?: number | Date,
): boolean {
  const nowMs = resolveNowMs(now);
  return (
    task.status === 'open' &&
    (classifyTaskTier(task, nowMs) === 0 ||
      isImminentCarouselCandidate(task, nowMs))
  );
}

export interface PartitionedTodayTasks {
  carousel: TaskRecord[];
  list: TaskRecord[];
  paused: TaskRecord[];
  done: TaskRecord[];
}

/**
 * Partition tasks into Carousel (max 4), Reminders list (no duplicates with Carousel),
 * paused, and completed lists.
 *
 * Carousel priority:
 *  1. `pinnedFirstId` (open, non-muted active Living Card or promoted nudge)
 *  2. Overdue / due-now tasks (`classifyTaskTier === 0`, highest snooze_count first, then soonest due_at)
 *  3. Imminent upcoming tasks (`snooze_count === 0`, `0 < due_at - nowMs <= IMMINENT_CAROUSEL_WINDOW_MS`),
 *     ordered soonest `due_at` first
 */
export function partitionTodayTasks(
  tasks: readonly TaskRecord[],
  now?: number | Date,
  maxCarousel = 4,
  pinnedFirstId?: string | null,
): PartitionedTodayTasks {
  const nowMs = resolveNowMs(now);
  const sorted = sortTasksByPriority(tasks, nowMs);
  const carousel: TaskRecord[] = [];
  const carouselIds = new Set<string>();
  const list: TaskRecord[] = [];
  const paused: TaskRecord[] = [];
  const done: TaskRecord[] = [];

  if (pinnedFirstId && maxCarousel > 0) {
    const pinned = sorted.find(
      (t) =>
        t.id === pinnedFirstId &&
        t.status === 'open' &&
        t.carousel_state !== 'muted',
    );
    if (pinned) {
      carousel.push(pinned);
      carouselIds.add(pinned.id);
    }
  }

  // Pass 1: Overdue / due-now Tier-0 tasks (already ordered by snooze_count desc, due_at asc)
  for (const task of sorted) {
    if (carousel.length >= maxCarousel) {
      break;
    }
    if (carouselIds.has(task.id)) {
      continue;
    }
    if (task.status === 'open' && classifyTaskTier(task, nowMs) === 0) {
      carousel.push(task);
      carouselIds.add(task.id);
    }
  }

  // Pass 2: Imminent upcoming tasks (within 15m, snooze_count === 0), soonest due_at first
  if (carousel.length < maxCarousel) {
    const imminent = sorted
      .filter(
        (t) =>
          !carouselIds.has(t.id) &&
          isImminentCarouselCandidate(t, nowMs, IMMINENT_CAROUSEL_WINDOW_MS),
      )
      .sort((a, b) => {
        const dueA = parseIsoTimestamp(a.due_at) ?? MAX_TIMESTAMP_MS;
        const dueB = parseIsoTimestamp(b.due_at) ?? MAX_TIMESTAMP_MS;
        if (dueA !== dueB) {
          return dueA - dueB;
        }
        if (a.important !== b.important) {
          return a.important ? -1 : 1;
        }
        return a.created_at.localeCompare(b.created_at);
      });

    for (const task of imminent) {
      if (carousel.length >= maxCarousel) {
        break;
      }
      carousel.push(task);
      carouselIds.add(task.id);
    }
  }

  // Pass 3: Partition remaining tasks with guaranteed zero duplicates vs carousel
  for (const task of sorted) {
    if (carouselIds.has(task.id)) {
      continue;
    }
    if (task.status === 'done') {
      done.push(task);
    } else if (task.status === 'paused') {
      paused.push(task);
    } else {
      list.push(task);
    }
  }

  return { carousel, list, paused, done };
}

export function groupTasksByCategory(
  tasks: readonly TaskRecord[],
  preferredOrder: readonly string[] = [
    'People & Admin',
    'Chores',
    'Assignments',
    'Personal',
  ],
): Array<{ groupName: string; tasks: TaskRecord[] }> {
  const map = new Map<string, TaskRecord[]>();
  for (const name of preferredOrder) {
    map.set(name, []);
  }
  for (const task of tasks) {
    const existing = map.get(task.group_name);
    if (existing) {
      existing.push(task);
    } else {
      map.set(task.group_name, [task]);
    }
  }
  const groups: Array<{ groupName: string; tasks: TaskRecord[] }> = [];
  for (const [groupName, items] of map.entries()) {
    if (items.length > 0) {
      groups.push({ groupName, tasks: items });
    }
  }
  return groups;
}
