import { useCallback, useEffect, useMemo, useState } from 'react';

import { audioPlayer } from '../../adapters/audioPlayer';
import {
  escalateTaskSnooze,
  launchLivingCard,
  speakClip,
  unlockAudioForGesture,
} from '../../adapters/ttsController';
import { partitionTodayTasks } from '../../core/ordering';
import { useRoastStore } from '../../core/store';
import { GREETING_SCENARIOS, getVoicePack } from '../../core/voicePacks';

export function DemoTriggers() {
  const tasks = useRoastStore((s) => s.tasks);
  const promotedTaskId = useRoastStore((s) => s.promotedTaskId);
  const voiceSettings = useRoastStore((s) => s.voiceSettings);
  const greetingScenarioIndex = useRoastStore((s) => s.greetingScenarioIndex);
  const triggerGreetingScenario = useRoastStore((s) => s.triggerGreetingScenario);
  const resetDemoState = useRoastStore((s) => s.resetDemoState);
  const showMomBanner = useRoastStore((s) => s.showMomBanner);
  const setActiveView = useRoastStore((s) => s.setActiveView);
  const setToast = useRoastStore((s) => s.setToast);

  const partitioned = useMemo(
    () => partitionTodayTasks(tasks, new Date(), 4, promotedTaskId),
    [promotedTaskId, tasks],
  );
  const nonCarouselTasks = partitioned.list;
  const primaryCarouselTask = partitioned.carousel[0] ?? nonCarouselTasks[0] ?? null;

  const [selectedTaskId, setSelectedTaskId] = useState<string>('');
  const [snoozing, setSnoozing] = useState<boolean>(false);
  const [resetting, setResetting] = useState<boolean>(false);

  // Keep dropdown selection pointing at a valid non-carousel open task
  useEffect(() => {
    if (nonCarouselTasks.length === 0) {
      if (selectedTaskId !== '') {
        setSelectedTaskId('');
      }
      return;
    }
    if (!nonCarouselTasks.some((t) => t.id === selectedTaskId)) {
      setSelectedTaskId(nonCarouselTasks[0].id);
    }
  }, [nonCarouselTasks, selectedTaskId]);

  const handleSnoozeEscalate = useCallback(async () => {
    const target = nonCarouselTasks.find((t) => t.id === selectedTaskId);
    if (!target || snoozing) {
      return;
    }
    setSnoozing(true);
    setActiveView('today');
    try {
      await escalateTaskSnooze(target);
    } catch {
      setToast('Could not snooze reminder.');
    } finally {
      setSnoozing(false);
    }
  }, [nonCarouselTasks, selectedTaskId, setActiveView, setToast, snoozing]);

  const handleGreetingTrigger = useCallback(
    (idx: number) => {
      const scenario = GREETING_SCENARIOS[idx];
      if (!scenario) {
        return;
      }
      setActiveView('today');
      triggerGreetingScenario(idx);
      void speakClip({
        clipId: 'greeting',
        text: scenario.tts,
        toneMode: scenario.tone,
        lateNight: scenario.lateNight,
        scenario: `greeting_${scenario.id}`,
      });
    },
    [setActiveView, triggerGreetingScenario],
  );

  const handleFireMomBanner = useCallback(() => {
    if (!primaryCarouselTask) {
      setToast('No open tasks available.');
      return;
    }
    const pack = getVoicePack(voiceSettings.packId);
    const isGentle =
      primaryCarouselTask.gentle_mode ||
      primaryCarouselTask.roast_level === 'gentle' ||
      voiceSettings.packId === 'gentle_only';
    const isCalmReminder = !isGentle && primaryCarouselTask.snooze_count === 0;
    const teaser = isGentle
      ? pack.carouselReply('gentle').ui
      : isCalmReminder
        ? pack.calmPreview(primaryCarouselTask.title, null).ui
        : pack.roastPreview(
            primaryCarouselTask.title,
            primaryCarouselTask.roast_level,
          ).ui;
    setActiveView('today');
    showMomBanner({
      taskId: primaryCarouselTask.id,
      eyebrow: isGentle
        ? 'Minder · Gentle check-in'
        : isCalmReminder
          ? 'Minder · Reminder'
          : primaryCarouselTask.snooze_count >= 3
            ? `Minder · ${primaryCarouselTask.snooze_count}x snoozed`
            : 'Minder · Incoming nudge',
      title: primaryCarouselTask.title,
      teaser,
      tone: isGentle ? 'gentle' : isCalmReminder ? 'reminder' : 'roast',
    });
  }, [primaryCarouselTask, setActiveView, setToast, showMomBanner, voiceSettings.packId]);

  const handleResetState = useCallback(async () => {
    if (resetting) {
      return;
    }
    setResetting(true);
    audioPlayer.stop();
    try {
      await resetDemoState();
      setToast('Demo state reset (10 tasks restored).');
    } catch (err) {
      setToast(
        err instanceof Error
          ? `Reset failed: ${err.message}`
          : 'Could not reset demo state.',
      );
    } finally {
      setResetting(false);
    }
  }, [resetDemoState, resetting, setToast]);

  return (
    <section
      className="hcard"
      aria-label="Fast Demo Triggers"
      data-testid="demo-triggers-card"
    >
      <div className="hcard-hd">
        <h2>Fast Demo Triggers</h2>
        <div className="seg">
          <button
            type="button"
            className="ghost accent"
            disabled={!primaryCarouselTask}
            onClick={handleFireMomBanner}
            data-testid="btn-fire-mom-banner"
          >
            Fire Mom Banner
          </button>
          <button
            type="button"
            className="ghost"
            disabled={!primaryCarouselTask}
            onClick={() => {
              if (primaryCarouselTask) {
                unlockAudioForGesture();
                void launchLivingCard(primaryCarouselTask.id, { spotlight: false });
              }
            }}
            data-testid="btn-spotlight-card"
          >
            Spotlight Card
          </button>
          <button
            type="button"
            className="ghost mini"
            disabled={resetting}
            onClick={() => void handleResetState()}
            data-testid="btn-reset-demo"
          >
            {resetting ? 'Resetting…' : 'Reset state'}
          </button>
        </div>
      </div>

      {/* Non-Carousel Task Dropdown + Snooze +1 (Escalate) */}
      <div className="sim-row">
        <select
          id="harnessSimTask"
          aria-label="Select open task to snooze"
          value={selectedTaskId}
          disabled={nonCarouselTasks.length === 0 || snoozing}
          onChange={(e) => setSelectedTaskId(e.target.value)}
        >
          {nonCarouselTasks.length > 0 ? (
            nonCarouselTasks.map((task) => (
              <option key={task.id} value={task.id}>
                {task.title} ({task.snooze_count}/3)
              </option>
            ))
          ) : (
            <option value="">No list tasks (click Reset state)</option>
          )}
        </select>
        <button
          type="button"
          className="ghost accent"
          disabled={nonCarouselTasks.length === 0 || snoozing}
          onClick={() => void handleSnoozeEscalate()}
          data-testid="btn-sim-snooze"
        >
          {snoozing ? 'Escalating…' : 'Snooze +1 (Escalate)'}
        </button>
      </div>

      {/* 6 Greeting Scenario Buttons */}
      <div className="scn" role="group" aria-label="Greeting scenarios">
        {GREETING_SCENARIOS.map((sc, idx) => (
          <button
            key={sc.id}
            type="button"
            aria-pressed={greetingScenarioIndex === idx}
            data-testid={`greeting-scenario-${sc.id}`}
            onClick={() => handleGreetingTrigger(idx)}
          >
            <b>{idx + 1}</b>
            <span>{sc.label}</span>
          </button>
        ))}
      </div>
    </section>
  );
}
