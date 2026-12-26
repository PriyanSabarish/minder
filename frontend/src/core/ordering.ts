/**
 * Section 6 5-tier priority ordering (pure TypeScript).
 * Mirrors backend/app/services/store.py (`classify_task_tier` & `sort_tasks_by_priority`).
 */

import type { TaskRecord, TaskStatus } from './types';

export type PriorityTier = 0 | 1 | 2 | 3 | 4;

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;
const MAX_TIMESTAMP_MS = Date.UTC(9999, 11, 31, 23, 59, 59);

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

/**
 * Return Section 6 priority tier (0 = Carousel .. 4 = Everything else):
 *  0: Dodged (snooze_count >= 3) or overdue (due_at < now) -> Carousel
 *  1: Important and due within 24h
 *  2: Important, due later (or no due_at)
 *  3: Not important, due within 24h
 *  4: Everything else
 */
export function classifyTaskTier(task: TaskRecord, now: Date = new Date()): PriorityTier {
  const nowMs = now.getTime();
  const dueMs = parseIsoTimestamp(task.due_at);
  const isOverdue = dueMs !== null && dueMs < nowMs;
  const isDodged = task.snooze_count >= 3;

  if (isDodged || isOverdue) {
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
 * Sort tasks using exact backend/app/services/store.py rules:
 * - Status order: open < paused < done
 * - Tier 0..4
 * - Tier 0 (Carousel): highest snooze_count first, then soonest due_at (nulls last), then created_at
 * - Tiers 1..4 (Lists): soonest due_at first (nulls last), snoozed before untouched, higher snooze_count first, then created_at
 */
export function sortTasksByPriority(
  tasks: readonly TaskRecord[],
  now: Date = new Date(),
): TaskRecord[] {
  return [...tasks].sort((a, b) => {
    const statusDiff = (STATUS_RANK[a.status] ?? 2) - (STATUS_RANK[b.status] ?? 2);
    if (statusDiff !== 0) {
      return statusDiff;
    }

    const tierA = classifyTaskTier(a, now);
    const tierB = classifyTaskTier(b, now);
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

export function isCarouselCandidate(task: TaskRecord, now: Date = new Date()): boolean {
  return task.status === 'open' && classifyTaskTier(task, now) === 0;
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
 * If `pinnedFirstId` names an open Tier-0 task (e.g. just snoozed to 3x), it is placed
 * in slot 0 of the carousel while preserving zero duplicates between carousel and list.
 */
export function partitionTodayTasks(
  tasks: readonly TaskRecord[],
  now: Date = new Date(),
  maxCarousel = 4,
  pinnedFirstId?: string | null,
): PartitionedTodayTasks {
  const sorted = sortTasksByPriority(tasks, now);
  const carousel: TaskRecord[] = [];
  const list: TaskRecord[] = [];
  const paused: TaskRecord[] = [];
  const done: TaskRecord[] = [];

  if (pinnedFirstId) {
    const pinned = sorted.find(
      (t) => t.id === pinnedFirstId && t.status === 'open' && classifyTaskTier(t, now) === 0,
    );
    if (pinned && maxCarousel > 0) {
      carousel.push(pinned);
    }
  }

  for (const task of sorted) {
    if (carousel.length > 0 && carousel[0].id === task.id) {
      continue;
    }
    if (task.status === 'done') {
      done.push(task);
    } else if (task.status === 'paused') {
      paused.push(task);
    } else if (classifyTaskTier(task, now) === 0 && carousel.length < maxCarousel) {
      carousel.push(task);
    } else {
      list.push(task);
    }
  }

  return { carousel, list, paused, done };
}

export function groupTasksByCategory(
  tasks: readonly TaskRecord[],
  preferredOrder: readonly string[] = ['Assignments', 'People & admin', 'Chores'],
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
