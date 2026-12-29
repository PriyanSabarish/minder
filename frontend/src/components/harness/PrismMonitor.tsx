import { useCallback, useMemo, useState } from 'react';

import { speakClip } from '../../adapters/ttsController';
import { ApiError, apiClient } from '../../core/apiClient';
import { partitionTodayTasks } from '../../core/ordering';
import { useRoastStore } from '../../core/store';
import {
  DISTRESS_SAFETY_THRESHOLD,
  type ExcuseBucket,
  type ToneMode,
} from '../../core/types';
import { getVoicePack, selectScriptText } from '../../core/voicePacks';

const BUCKET_ROWS: ReadonlyArray<{ key: ExcuseBucket; label: string }> = [
  { key: 'not_okay', label: 'Not okay' },
  { key: 'busy', label: 'Busy' },
  { key: 'too_much', label: 'Too much' },
  { key: 'later', label: 'Later' },
];

const EXCUSE_PRESETS: ReadonlyArray<{ label: string; text: string }> = [
  {
    label: 'Distress',
    text: "Honestly I'm just drained and overwhelmed tonight",
  },
  {
    label: 'Busy',
    text: 'Stuck on an overnight shift till ten pm',
  },
  {
    label: 'Too much',
    text: 'This assignment is huge, no idea where to start',
  },
  {
    label: 'Excuse',
    text: 'Watching one more episode, do it later',
  },
];

const BUCKET_LABEL_MAP: Record<ExcuseBucket, string> = {
  not_okay: 'Not okay',
  busy: 'Busy',
  too_much: 'Too much',
  later: 'Later',
};

export function PrismMonitor() {
  const tasks = useRoastStore((s) => s.tasks);
  const promotedTaskId = useRoastStore((s) => s.promotedTaskId);
  const carouselIndex = useRoastStore((s) => s.carouselIndex);
  const voiceSettings = useRoastStore((s) => s.voiceSettings);
  const lastPrism = useRoastStore((s) => s.lastPrism);
  const lastPrismInput = useRoastStore((s) => s.lastPrismInput);
  const prismLoading = useRoastStore((s) => s.prismLoading);
  const prismError = useRoastStore((s) => s.prismError);

  const evaluateTaskExcuse = useRoastStore((s) => s.evaluateTaskExcuse);
  const setPrismTelemetry = useRoastStore((s) => s.setPrismTelemetry);
  const setActiveView = useRoastStore((s) => s.setActiveView);
  const setToast = useRoastStore((s) => s.setToast);

  const [input, setInput] = useState<string>('');
  const [localLoading, setLocalLoading] = useState<boolean>(false);

  const carouselTasks = useMemo(
    () => partitionTodayTasks(tasks, new Date(), 4, promotedTaskId).carousel,
    [promotedTaskId, tasks],
  );
  const activeTask = carouselTasks[carouselIndex] ?? carouselTasks[0] ?? null;

  const isBusy = prismLoading || localLoading;

  const runExcuse = useCallback(
    async (rawText: string) => {
      const clean = rawText.trim();
      if (!clean || isBusy) {
        return;
      }

      setLocalLoading(true);
      const pack = getVoicePack(voiceSettings.packId);
      try {
        if (activeTask) {
          setActiveView('today');
          const result = await evaluateTaskExcuse(activeTask.id, clean);
          const stateSnapshot = useRoastStore.getState();
          const spokenOverride = stateSnapshot.carouselScripts[activeTask.id]?.tts;
          const replyScript =
            spokenOverride ||
            selectScriptText(
              pack.carouselReply(result.routed_state),
              voiceSettings.nativeScript,
            );
          const toneMode: ToneMode = result.gentle_mode
            ? 'gentle'
            : result.routed_state === 'later'
              ? 'roast'
              : 'calm';

          if (result.gentle_mode) {
            setToast('Safety Gate: Gentle mode forced (--t: 0).');
          }

          void speakClip({
            clipId: `card:${activeTask.id}`,
            text: replyScript,
            toneMode,
            scenario: `prism_${result.routed_state}`,
          });
        } else {
          const result = await apiClient.evaluatePrism({
            task: 'Active reminder',
            snooze_count: 3,
            excuse: clean,
          });
          setPrismTelemetry(clean, result);
          const latest = useRoastStore.getState().lastPrism ?? result;
          const replyScript = selectScriptText(
            pack.carouselReply(latest.routed_state),
            voiceSettings.nativeScript,
          );
          const toneMode: ToneMode = latest.gentle_mode
            ? 'gentle'
            : latest.routed_state === 'later'
              ? 'roast'
              : 'calm';

          void speakClip({
            clipId: 'harness-prism-reply',
            text: replyScript,
            toneMode,
            scenario: `prism_${latest.routed_state}`,
          });
        }
      } catch (err) {
        if (err instanceof ApiError) {
          const retryNote =
            err.retryAfterSeconds !== undefined
              ? ` Retry in ${err.retryAfterSeconds}s.`
              : '';
          setToast(`Prism error (${err.status || err.code}): ${err.message}${retryNote}`);
        } else {
          setToast(
            err instanceof Error
              ? `Prism error: ${err.message}`
              : 'Could not reach Sarvam Prism.',
          );
        }
      } finally {
        setLocalLoading(false);
      }
    },
    [
      activeTask,
      evaluateTaskExcuse,
      isBusy,
      setActiveView,
      setPrismTelemetry,
      setToast,
      voiceSettings.nativeScript,
      voiceSettings.packId,
    ],
  );

  const distressScore = lastPrism?.distress_floor.noul ?? null;
  const notOkayProb = lastPrism?.excuse_bucket.probabilities.not_okay ?? 0;
  const safetyTriggered = Boolean(
    lastPrism &&
      (lastPrism.safety_override_triggered ||
        lastPrism.distress_floor.noul >= DISTRESS_SAFETY_THRESHOLD ||
        notOkayProb >= DISTRESS_SAFETY_THRESHOLD),
  );

  const winningBucket: ExcuseBucket | null = lastPrism
    ? safetyTriggered
      ? 'not_okay'
      : lastPrism.excuse_bucket.choice
    : null;

  return (
    <section
      className="hcard"
      aria-label="Sarvam Prism Excuse Probability Monitor"
      data-testid="prism-monitor-card"
    >
      <div className="hcard-hd">
        <h2>Sarvam Prism &middot; Excuse Probability Gate</h2>
        <span className="hmeta">Safety floor: noul / not_okay &ge; 0.35</span>
      </div>

      {/* 3-Question Live Score Pills */}
      <div className="prism-pills">
        <span
          className={`prism-pill${
            distressScore !== null && distressScore >= DISTRESS_SAFETY_THRESHOLD
              ? ' danger'
              : ''
          }`}
          data-testid="prism-noul-pill"
        >
          distress_floor.noul:{' '}
          <strong>
            {distressScore !== null ? `${Math.round(distressScore * 100)}%` : '--'}
          </strong>
        </span>
        <span className="prism-pill" data-testid="prism-readiness-pill">
          roast_readiness:{' '}
          <strong>
            {lastPrism
              ? `${lastPrism.roast_readiness.score.toFixed(1)} (lvl ${lastPrism.roast_level})`
              : '--'}
          </strong>
        </span>
        {lastPrism ? (
          <span className="prism-pill">
            {Math.round(lastPrism.latency_ms)} ms
          </span>
        ) : null}
      </div>

      {/* 4 Animated Bucket Probability Bars */}
      <div className="prism-box" role="list" aria-label="Prism bucket probabilities">
        {BUCKET_ROWS.map(({ key, label }) => {
          const prob = lastPrism?.excuse_bucket.probabilities[key] ?? 0;
          const pct = Math.round(prob * 100);
          const isSafeHit = key === 'not_okay' && safetyTriggered;
          const isWinner = !safetyTriggered && winningBucket === key;
          return (
            <div
              key={key}
              role="listitem"
              className={`pbar${isSafeHit ? ' safe-hit' : isWinner ? ' win' : ''}`}
            >
              <span className="plab">{label}</span>
              <div className="ptrack">
                <div className="pfill" style={{ width: `${pct}%` }} />
              </div>
              <span className="pval">{lastPrism ? `${pct}%` : '--'}</span>
            </div>
          );
        })}
      </div>

      {/* Verdict / High-Contrast Safety Override Banner */}
      <div
        className={`prism-verdict${safetyTriggered ? ' safe' : ''}`}
        role="status"
        aria-live="polite"
        data-testid="prism-verdict-banner"
      >
        {isBusy ? (
          <span>Evaluating 3-question gate via sarvam-prism…</span>
        ) : prismError ? (
          <span>Prism error: {prismError}</span>
        ) : !lastPrism ? (
          <span>
            Waiting for an excuse via phone card or quick preset below
            {activeTask ? ` (targets "${activeTask.title}")` : ''}.
          </span>
        ) : safetyTriggered ? (
          <span>
            <strong>SAFETY OVERRIDE TRIGGERED:</strong> noul ={' '}
            {Math.round(lastPrism.distress_floor.noul * 100)}% &middot; P(not_okay)
            = {Math.round(notOkayProb * 100)}% &ge; 35% &rarr; Forced{' '}
            <b>Gentle mode</b> (roast_level = 0, --t: 0).
          </span>
        ) : (
          <span>
            Input &ldquo;
            {(lastPrismInput ?? '').slice(0, 44)}
            {(lastPrismInput ?? '').length > 44 ? '…' : ''}&rdquo; &rarr; Routed to{' '}
            <b>{BUCKET_LABEL_MAP[lastPrism.excuse_bucket.choice]}</b> (
            {Math.round(lastPrism.excuse_bucket.confidence * 100)}%) &middot;
            roast_level = {lastPrism.roast_level}.
          </span>
        )}
      </div>

      {/* Free-text Excuse Input + Route Button */}
      <div className="quick-exc">
        <input
          type="text"
          id="harnessExcuseInput"
          value={input}
          disabled={isBusy}
          placeholder='Test excuse, e.g. "honestly drained, can&#39;t deal tonight"'
          aria-label="Test excuse for Sarvam Prism"
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void runExcuse(input);
            }
          }}
        />
        <button
          type="button"
          disabled={isBusy || !input.trim()}
          onClick={() => void runExcuse(input)}
        >
          {isBusy ? '…' : 'Route'}
        </button>
      </div>

      {/* 4 One-Click Excuse Presets */}
      <div className="seg" style={{ marginTop: 8 }}>
        {EXCUSE_PRESETS.map((preset) => (
          <button
            key={preset.label}
            type="button"
            className="ghost"
            disabled={isBusy}
            data-testid={`prism-preset-${preset.label.toLowerCase().replace(/\s+/g, '-')}`}
            onClick={() => {
              setInput(preset.text);
              void runExcuse(preset.text);
            }}
          >
            {preset.label}
          </button>
        ))}
      </div>
    </section>
  );
}
