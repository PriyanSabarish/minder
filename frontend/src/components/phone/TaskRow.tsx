import { useMemo, useState } from 'react';

import { speakClip } from '../../adapters/ttsController';
import { apiClient } from '../../core/apiClient';
import { parseIsoTimestamp } from '../../core/ordering';
import { useRoastStore } from '../../core/store';
import type { NumericRoastLevel, TaskRecord, ToneMode } from '../../core/types';
import { getVoicePack, selectScriptText } from '../../core/voicePacks';

interface TaskRowProps {
  task: TaskRecord;
  showGroupSubtitle?: boolean;
  onPromoted?: () => void;
}

function formatShortDue(dueAt: string | null): string {
  const ts = parseIsoTimestamp(dueAt);
  if (ts === null) {
    return 'No time';
  }
  const date = new Date(ts);
  const now = new Date();

  const hours = date.getHours();
  const minutes = date.getMinutes();
  const hour12 = hours % 12 || 12;
  const suffix = hours < 12 ? 'am' : 'pm';
  const timeStr =
    minutes === 0
      ? `${hour12} ${suffix}`
      : `${hour12}:${String(minutes).padStart(2, '0')} ${suffix}`;

  const sameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate();

  if (sameDay(date, now)) {
    return timeStr;
  }

  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  if (sameDay(date, tomorrow)) {
    return `Tomorrow ${timeStr}`;
  }

  const weekday = date.toLocaleDateString('en-GB', { weekday: 'short' });
  return `${weekday} ${timeStr}`;
}

export function TaskRow({ task, showGroupSubtitle = false, onPromoted }: TaskRowProps) {
  const voiceSettings = useRoastStore((s) => s.voiceSettings);
  const toggleTaskDone = useRoastStore((s) => s.toggleTaskDone);
  const snoozeTask = useRoastStore((s) => s.snoozeTask);
  const setCarouselScript = useRoastStore((s) => s.setCarouselScript);
  const setToast = useRoastStore((s) => s.setToast);

  const [checked, setChecked] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [snoozing, setSnoozing] = useState(false);

  const pack = useMemo(() => getVoicePack(voiceSettings.packId), [voiceSettings.packId]);
  const dueLabel = useMemo(() => formatShortDue(task.due_at), [task.due_at]);

  const isOverdue = useMemo(() => {
    const ts = parseIsoTimestamp(task.due_at);
    return ts !== null && ts < Date.now();
  }, [task.due_at]);

  const isRed = !task.gentle_mode && task.status !== 'done' && (task.snooze_count >= 3 || isOverdue);

  const roastSubtitle = useMemo(() => {
    if (task.status === 'done' || task.snooze_count <= 0) {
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
      const updated = await snoozeTask(task.id);
      if (!updated) {
        return;
      }

      const nextCount = updated.snooze_count;
      const isGentle = updated.gentle_mode || voiceSettings.packId === 'gentle_only';
      const toneMode: ToneMode = isGentle
        ? 'gentle'
        : nextCount >= 3
          ? 'roast'
          : nextCount === 2
            ? 'tease'
            : 'calm';

      const numericLevel: NumericRoastLevel = isGentle
        ? 0
        : nextCount >= 3
          ? 3
          : nextCount === 2
            ? 2
            : 1;

      if (nextCount >= 3) {
        setToast(`${task.title}: Dodged (${nextCount}×) → promoted to carousel`);
        onPromoted?.();
      } else if (nextCount === 2) {
        setToast(`${task.title}: Snooze 2 (Sarcastic)`);
      } else {
        setToast(`${task.title}: Snooze 1 (Calm)`);
      }

      let scriptToSpeak: string;
      if (isGentle) {
        scriptToSpeak = selectScriptText(
          pack.roastPreview(task.title, 'gentle'),
          voiceSettings.nativeScript,
        );
      } else if (nextCount === 1) {
        scriptToSpeak = selectScriptText(
          pack.calmPreview(task.title, dueLabel === 'No time' ? null : dueLabel),
          voiceSettings.nativeScript,
        );
      } else {
        const fallbackVariant =
          nextCount >= 3
            ? pack.roastPreview(task.title, task.roast_level)
            : pack.sarcasticNudge(task.title);
        scriptToSpeak = selectScriptText(fallbackVariant, voiceSettings.nativeScript);

        try {
          const roastRes = await apiClient.generateRoast({
            task: task.title,
            snooze_count: nextCount,
            tone_mode: toneMode,
            roast_level: numericLevel,
            voice_pack: voiceSettings.packId,
            language_code: pack.languageCode,
            native_script: voiceSettings.nativeScript,
            late_night: false,
          });
          if (roastRes.script.trim()) {
            scriptToSpeak = roastRes.script.trim();
          }
        } catch {
          // Fall back cleanly to voice pack script when 105B is offline or rate-limited
        }
      }

      if (nextCount >= 3) {
        setCarouselScript(task.id, scriptToSpeak);
      }

      void speakClip({
        clipId: nextCount >= 3 ? `card:${task.id}` : `snooze:${task.id}:${nextCount}`,
        text: scriptToSpeak,
        toneMode,
      });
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
                <span className="rtime">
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

            {roastSubtitle ? (
              <span className="roast">
                <span className={`rt${isRed ? ' red' : ''}`}>{roastSubtitle}</span>
                <span className={`d3${isRed ? ' red' : ''}`} aria-label={`${task.snooze_count} of 3 snoozes`}>
                  {[0, 1, 2].map((dotIdx) => (
                    <i key={dotIdx} className={dotIdx < task.snooze_count ? 'f' : ''} />
                  ))}
                </span>
              </span>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
