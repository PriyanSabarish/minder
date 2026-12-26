import { useCallback, useEffect, useMemo, useState } from 'react';

import { audioPlayer } from '../../adapters/audioPlayer';
import { escalateTaskSnooze, speakClip } from '../../adapters/ttsController';
import { partitionTodayTasks } from '../../core/ordering';
import { useRoastStore } from '../../core/store';
import { GREETING_SCENARIOS } from '../../core/voicePacks';

export function DemoTriggers() {
  const tasks = useRoastStore((s) => s.tasks);
  const promotedTaskId = useRoastStore((s) => s.promotedTaskId);
  const greetingScenarioIndex = useRoastStore((s) => s.greetingScenarioIndex);
  const triggerGreetingScenario = useRoastStore((s) => s.triggerGreetingScenario);
  const resetDemoState = useRoastStore((s) => s.resetDemoState);
  const setActiveView = useRoastStore((s) => s.setActiveView);
  const setToast = useRoastStore((s) => s.setToast);

  const nonCarouselTasks = useMemo(
    () => partitionTodayTasks(tasks, new Date(), 4, promotedTaskId).list,
    [promotedTaskId, tasks],
  );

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

  const handleResetState = useCallback(async () => {
    if (resetting) {
      return;
    }
    setResetting(true);
    audioPlayer.stop();
    try {
      await resetDemoState();
      setToast('Demo state reset (8 tasks restored).');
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
