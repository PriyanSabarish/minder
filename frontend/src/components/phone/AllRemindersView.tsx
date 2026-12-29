import { useMemo, useState } from 'react';

import { useLiveClock } from '../../adapters/useLiveClock';
import { sortTasksByPriority } from '../../core/ordering';
import { useRoastStore } from '../../core/store';
import { TaskRow } from './TaskRow';

type FilterChipId =
  | 'all'
  | 'People & Admin'
  | 'Chores'
  | 'Assignments'
  | 'Personal'
  | 'goals';

const CHIPS: ReadonlyArray<{ id: FilterChipId; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'People & Admin', label: 'People' },
  { id: 'Chores', label: 'Chores' },
  { id: 'Assignments', label: 'Assignments' },
  { id: 'Personal', label: 'Personal' },
  { id: 'goals', label: 'Habits' },
];

interface AllRemindersViewProps {
  active: boolean;
}

export function AllRemindersView({ active }: AllRemindersViewProps) {
  const tasks = useRoastStore((s) => s.tasks);
  const habits = useRoastStore((s) => s.habits);
  const setActiveView = useRoastStore((s) => s.setActiveView);

  const [filter, setFilter] = useState<FilterChipId>('all');
  const [doneOpen, setDoneOpen] = useState(false);

  const { nowMs } = useLiveClock();

  const { openTasks, doneTasks } = useMemo(() => {
    const sorted = sortTasksByPriority(tasks, nowMs);
    const matchesFilter = (groupName: string) =>
      filter === 'all' ? true : groupName === filter;

    return {
      openTasks: sorted.filter((t) => t.status === 'open' && matchesFilter(t.group_name)),
      doneTasks: sorted.filter((t) => t.status === 'done' && matchesFilter(t.group_name)),
    };
  }, [filter, nowMs, tasks]);

  return (
    <section
      className={`view${active ? '' : ' right'}`}
      aria-label="All reminders"
      aria-hidden={!active}
    >
      <div className="scroll">
        <button
          type="button"
          className="back"
          onClick={() => setActiveView('today')}
        >
          <span>
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="#F2F2F2"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M15 6l-6 6 6 6" />
            </svg>
          </span>
          Today
        </button>

        <h1 className="gtitle">All reminders</h1>

        <div className="chips" role="tablist" aria-label="Filter reminders">
          {CHIPS.map((chip) => (
            <button
              key={chip.id}
              type="button"
              role="tab"
              className="chp"
              aria-selected={filter === chip.id}
              onClick={() => setFilter(chip.id)}
            >
              {chip.label}
            </button>
          ))}
        </div>

        {filter === 'goals' ? (
          <section className="sec first">
            {habits.map((habit) => (
              <div key={habit.id} className="rw">
                <div className="rw-in">
                  <div className="row">
                    <div className="rbody">
                      <span className="r1">
                        <span className="rtitle">{habit.title}</span>
                        <span className="rtime">
                          {habit.count} of {habit.target} {habit.unit ?? ''}
                        </span>
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </section>
        ) : (
          <>
            <section className="sec first">
              {openTasks.length > 0 ? (
                openTasks.map((task) => (
                  <TaskRow key={task.id} task={task} showGroupSubtitle />
                ))
              ) : (
                <div className="empty">Nothing here.</div>
              )}
            </section>

            {doneTasks.length > 0 ? (
              <>
                <button
                  type="button"
                  className="acc-h"
                  aria-expanded={doneOpen}
                  onClick={() => setDoneOpen((prev) => !prev)}
                >
                  <span className="l">{doneTasks.length} done</span>
                  <svg
                    width="18"
                    height="18"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="#8C8C8C"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M6 9l6 6 6-6" />
                  </svg>
                </button>
                <div className={`acc-b${doneOpen ? ' open' : ''}`}>
                  <div>
                    {doneTasks.map((task) => (
                      <div key={task.id} className="donerow">
                        <svg
                          width="16"
                          height="16"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="#8C8C8C"
                          strokeWidth="1.8"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                        >
                          <path d="M5 12.5l4.5 4.5L19 7.5" />
                        </svg>
                        <span>{task.title}</span>
                      </div>
                    ))}
                  </div>
                </div>
              </>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}
