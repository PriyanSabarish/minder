import { useEffect, useMemo, useRef, useState } from 'react';

import { useLiveClock } from '../../adapters/useLiveClock';
import { partitionTodayTasks } from '../../core/ordering';
import { useRoastStore } from '../../core/store';
import { computeHoursUntilDue } from '../../core/timeMapping';
import type { TaskRecord } from '../../core/types';
import { TaskRow } from './TaskRow';

const DEFAULT_GROUPS = [
  'People & Admin',
  'Chores',
  'Assignments',
  'Personal',
] as const;
const GROUP_PREVIEW_LIMIT = 3;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

interface RemindersListProps {
  onTaskPromoted?: () => void;
}

export function RemindersList({ onTaskPromoted }: RemindersListProps) {
  const tasks = useRoastStore((s) => s.tasks);
  const promotedTaskId = useRoastStore((s) => s.promotedTaskId);
  const livingCard = useRoastStore((s) => s.livingCard);
  const sortByTime = useRoastStore((s) => s.sortByTime);
  const setSortByTime = useRoastStore((s) => s.setSortByTime);
  const setActiveView = useRoastStore((s) => s.setActiveView);

  const [menuOpen, setMenuOpen] = useState(false);
  const menuWrapRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    if (!menuOpen) {
      return;
    }
    const onPointerDown = (e: MouseEvent) => {
      if (menuWrapRef.current && !menuWrapRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  const { nowMs } = useLiveClock();

  const pinnedId =
    livingCard.state !== 'IDLE' && livingCard.activeTaskId
      ? livingCard.activeTaskId
      : promotedTaskId;

  // Uses the exact same partitionTodayTasks() call as ProblemCarousel -> zero duplicates guaranteed
  const listTasks = useMemo(
    () => partitionTodayTasks(tasks, nowMs, 4, pinnedId).list,
    [nowMs, pinnedId, tasks],
  );

  const groupedSections = useMemo(() => {
    const map = new Map<string, TaskRecord[]>();
    for (const name of DEFAULT_GROUPS) {
      map.set(name, []);
    }
    for (const task of listTasks) {
      const existing = map.get(task.group_name);
      if (existing) {
        existing.push(task);
      } else {
        map.set(task.group_name, [task]);
      }
    }
    return Array.from(map.entries()).map(([groupName, groupTasks]) => ({
      groupName,
      totalCount: groupTasks.length,
      visibleTasks: groupTasks.slice(0, GROUP_PREVIEW_LIMIT),
    }));
  }, [listTasks]);

  const timeSections = useMemo(() => {
    const todayItems: TaskRecord[] = [];
    const upcomingItems: TaskRecord[] = [];
    for (const task of listTasks) {
      const hrsUntilDue = computeHoursUntilDue(task.due_at, nowMs);
      if (hrsUntilDue !== null && hrsUntilDue <= 24) {
        todayItems.push(task);
      } else {
        upcomingItems.push(task);
      }
    }
    return { todayItems, upcomingItems };
  }, [listTasks, nowMs]);

  return (
    <div id="secs">
      <div className="rhead">
        <span className="lab">Reminders</span>
        <span className="vwrap" ref={menuWrapRef}>
          <button
            type="button"
            className="vbtn"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((prev) => !prev)}
          >
            {sortByTime ? 'By time' : 'By group'}
            <svg
              width="10"
              height="10"
              viewBox="0 0 24 24"
              fill="none"
              stroke="#8C8C8C"
              strokeWidth="3"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M5 9l7 7 7-7" />
            </svg>
          </button>

          {menuOpen ? (
            <div className="vmenu" role="menu">
              <button
                type="button"
                role="menuitemradio"
                aria-checked={!sortByTime}
                onClick={() => {
                  setSortByTime(false);
                  setMenuOpen(false);
                }}
              >
                <span>By group</span>
                {!sortByTime ? <span aria-hidden="true">&#10003;</span> : null}
              </button>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={sortByTime}
                onClick={() => {
                  setSortByTime(true);
                  setMenuOpen(false);
                }}
              >
                <span>By time</span>
                {sortByTime ? <span aria-hidden="true">&#10003;</span> : null}
              </button>
            </div>
          ) : null}
        </span>
      </div>

      {sortByTime ? (
        <>
          <section className="sec first">
            <div className="sh">
              <h2>Today</h2>
              <span className="doto">{pad2(timeSections.todayItems.length)}</span>
            </div>
            {timeSections.todayItems.length > 0 ? (
              timeSections.todayItems.map((task) => (
                <TaskRow
                  key={task.id}
                  task={task}
                  showGroupSubtitle
                  onPromoted={onTaskPromoted}
                />
              ))
            ) : (
              <div className="empty">Nothing left today.</div>
            )}
          </section>

          {timeSections.upcomingItems.length > 0 ? (
            <section className="sec">
              <div className="sh">
                <h2>Later</h2>
                <span className="doto">{pad2(timeSections.upcomingItems.length)}</span>
              </div>
              {timeSections.upcomingItems.map((task) => (
                <TaskRow
                  key={task.id}
                  task={task}
                  showGroupSubtitle
                  onPromoted={onTaskPromoted}
                />
              ))}
            </section>
          ) : null}
        </>
      ) : (
        groupedSections.map((section, idx) => (
          <section
            key={section.groupName}
            className={`sec${idx === 0 ? ' first' : ''}`}
          >
            <div className="sh">
              <button
                type="button"
                className="gh"
                onClick={() => setActiveView('group', section.groupName)}
              >
                <h2>{section.groupName}</h2>
                <svg
                  width="8"
                  height="12"
                  viewBox="0 0 8 12"
                  fill="none"
                  stroke="#8C8C8C"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M1.5 1.5L6.5 6l-5 4.5" />
                </svg>
              </button>
              <span className="doto">{pad2(section.totalCount)}</span>
            </div>

            {section.visibleTasks.length > 0 ? (
              section.visibleTasks.map((task) => (
                <TaskRow
                  key={task.id}
                  task={task}
                  onPromoted={onTaskPromoted}
                />
              ))
            ) : (
              <div className="empty">Nothing left here.</div>
            )}
          </section>
        ))
      )}
    </div>
  );
}
