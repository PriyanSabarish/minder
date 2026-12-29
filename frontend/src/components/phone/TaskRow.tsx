import { useMemo, useState } from 'react';

import { escalateTaskSnooze } from '../../adapters/ttsController';
import { useLiveClock } from '../../adapters/useLiveClock';
import { useRoastStore } from '../../core/store';
import { formatDueLabel } from '../../core/timeMapping';
import type { TaskRecord } from '../../core/types';
import { getVoicePack } from '../../core/voicePacks';

interface TaskRowProps {
  task: TaskRecord;
  showGroupSubtitle?: boolean;
  onPromoted?: () => void;
}

export function TaskRow({ task, showGroupSubtitle = false, onPromoted }: TaskRowProps) {
  const voiceSettings = useRoastStore((s) => s.voiceSettings);
  const toggleTaskDone = useRoastStore((s) => s.toggleTaskDone);
  const setToast = useRoastStore((s) => s.setToast);
  const { nowMs, tzOffsetMinutes } = useLiveClock();

  const [checked, setChecked] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [snoozing, setSnoozing] = useState(false);

  const pack = useMemo(() => getVoicePack(voiceSettings.packId), [voiceSettings.packId]);
  const dueInfo = useMemo(
    () => formatDueLabel(task.due_at, nowMs, tzOffsetMinutes),
    [nowMs, task.due_at, tzOffsetMinutes],
  );
  const dueLabel = dueInfo.label;
  const isOverdue = dueInfo.isOverdue;
  const isMuted = task.carousel_state === 'muted' && task.status !== 'done';

  const isRed =
    !isMuted &&
    !task.gentle_mode &&
    task.status !== 'done' &&
    (task.snooze_count >= 3 || isOverdue);

  const roastSubtitle = useMemo(() => {
    if (task.status === 'done') {
      return null;
    }
    if (isMuted) {
      return 'Muted';
    }
    if (task.snooze_count <= 0) {
      return null;
    }
    if (task.gentle_mode || voiceSettings.packId === 'gentle_only') {
      return 'Gentle mode · take it at your pace.';
    }
    if (task.snooze_count === 1) {
      return 'Snoozed once. Still time.';
    }
    if (task.snooze_count === 2) {
      return pack.sarcasticNudge(task.title).ui;
    }
    return pack.roastPreview(task.title, task.roast_level).ui;
  }, [
    isMuted,
    pack,
    task.gentle_mode,
    task.roast_level,
    task.snooze_count,
    task.status,
    task.title,
    voiceSettings.packId,
  ]);

  const handleDone = () => {
    if (checked || leaving) {
      return;
    }
    setChecked(true);
    const reduced =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    if (reduced) {
      void toggleTaskDone(task.id).then(() => setToast('Marked done.'));
      return;
    }

    window.setTimeout(() => {
      setLeaving(true);
      window.setTimeout(() => {
        void toggleTaskDone(task.id)
          .then(() => setToast('Marked done.'))
          .catch(() => {
            setChecked(false);
            setLeaving(false);
            setToast('Could not complete reminder.');
          });
      }, 280);
    }, 260);
  };

  const handleSnooze = async () => {
    if (snoozing || checked || leaving) {
      return;
    }
    setSnoozing(true);
    try {
      await escalateTaskSnooze(task, { onPromoted });
    } catch {
      setToast('Could not snooze reminder.');
    } finally {
      setSnoozing(false);
    }
  };

  return (
    <div className={`rw${leaving ? ' leave' : ''}`} data-row={task.id}>
      <div className="rw-in">
        <div className={`row${task.important ? ' imp' : ''}`}>
          <button
            type="button"
            className={`cb${checked ? ' on' : ''}`}
            aria-label={`Mark ${task.title} done`}
            onClick={handleDone}
          >
            <span className="circ">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M5 12.5l4.5 4.5L19 7.5" />
              </svg>
            </span>
          </button>

          <div className="rbody">
            <span className="r1">
              <span className="rtitle">{task.title}</span>
              <span className="rright">
                <span className={`rtime${isOverdue && !task.gentle_mode && !isMuted ? ' overdue' : ''}`}>
                  {task.important ? <i className="dia" aria-hidden="true" /> : null}
                  {dueLabel}
                </span>
                <button
                  type="button"
                  className="rsnz"
                  title="Simulate snooze escalation"
                  aria-label={`Snooze ${task.title}`}
                  disabled={snoozing}
                  onClick={() => void handleSnooze()}
                >
                  +1z
                </button>
              </span>
            </span>

            {showGroupSubtitle ? <span className="rgrp">{task.group_name}</span> : null}

            {roastSubtitle && !isMuted ? (
              <span className="roast">
                <span className={`rt${isRed ? ' red' : ''}`}>{roastSubtitle}</span>
                <span className={`d3${isRed ? ' red' : ''}`} aria-label={`${task.snooze_count} of 3 snoozes`}>
                  {[0, 1, 2].map((dotIdx) => (
                    <i key={dotIdx} className={dotIdx < task.snooze_count ? 'f' : ''} />
                  ))}
                </span>
              </span>
            ) : isMuted ? (
              <span className="roast">
                <span className="rt">
                  <span className="rmuted">Muted</span>
                  Tap +1z to resume
                </span>
                {task.snooze_count > 0 ? (
                  <span className="d3" aria-label={`${task.snooze_count} of 3 snoozes`}>
                    {[0, 1, 2].map((dotIdx) => (
                      <i key={dotIdx} className={dotIdx < task.snooze_count ? 'f' : ''} />
                    ))}
                  </span>
                ) : null}
              </span>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
