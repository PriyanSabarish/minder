import { useEffect, useMemo, useState } from 'react';

import { useLiveClock } from '../../adapters/useLiveClock';
import { sortTasksByPriority } from '../../core/ordering';
import { useRoastStore } from '../../core/store';
import { TaskRow } from './TaskRow';

interface GroupViewProps {
  active: boolean;
}

export function GroupView({ active }: GroupViewProps) {
  const tasks = useRoastStore((s) => s.tasks);
  const selectedGroup = useRoastStore((s) => s.selectedGroup);
  const setActiveView = useRoastStore((s) => s.setActiveView);

  const [doneOpen, setDoneOpen] = useState(false);

  // Reset accordion when switching to another category
  useEffect(() => {
    setDoneOpen(false);
  }, [selectedGroup]);

  const groupName = selectedGroup ?? 'People & Admin';

  const { nowMs } = useLiveClock();

  const { openTasks, doneTasks } = useMemo(() => {
    const sorted = sortTasksByPriority(tasks, nowMs);
    return {
      openTasks: sorted.filter((t) => t.status === 'open' && t.group_name === groupName),
      doneTasks: sorted.filter((t) => t.status === 'done' && t.group_name === groupName),
    };
  }, [groupName, nowMs, tasks]);

  return (
    <section
      className={`view${active ? '' : ' right'}`}
      aria-label={groupName}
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

        <h1 className="gtitle">{groupName}</h1>

        <section className="sec first gsec">
          {openTasks.length > 0 ? (
            openTasks.map((task) => <TaskRow key={task.id} task={task} />)
          ) : (
            <div className="empty">Nothing left here.</div>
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
      </div>
    </section>
  );
}
