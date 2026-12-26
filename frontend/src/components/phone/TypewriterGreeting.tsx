import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { speakClip } from '../../adapters/ttsController';
import { partitionTodayTasks } from '../../core/ordering';
import { useRoastStore } from '../../core/store';
import type { ToneMode } from '../../core/types';
import {
  GREETING_SCENARIOS,
  getVoicePack,
  selectScriptText,
} from '../../core/voicePacks';

interface GreetingScript {
  line1: string;
  bold: string;
  grey: string;
  tts: string;
  tone: ToneMode;
  lateNight: boolean;
}

const TIMING = {
  min: 30,
  max: 58,
  pause: 140,
  hold: 500,
  feed: 230,
  fade: 120,
  budget: 2250,
} as const;

function formatTodayDate(date: Date): string {
  const weekday = date.toLocaleDateString('en-GB', { weekday: 'short' });
  const day = date.getDate();
  const month = date.toLocaleDateString('en-GB', { month: 'short' });
  return `${weekday} ${day} ${month}`;
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function TypewriterGreeting() {
  const tasks = useRoastStore((s) => s.tasks);
  const promotedTaskId = useRoastStore((s) => s.promotedTaskId);
  const voiceSettings = useRoastStore((s) => s.voiceSettings);
  const lateNightMode = useRoastStore((s) => s.lateNightMode);
  const greetingScenarioIndex = useRoastStore((s) => s.greetingScenarioIndex);
  const greetingReplayNonce = useRoastStore((s) => s.greetingReplayNonce);
  const audioStatus = useRoastStore((s) => s.audioStatus);
  const activeClipId = useRoastStore((s) => s.activeClipId);

  const carouselCount = useMemo(
    () => partitionTodayTasks(tasks, new Date(), 4, promotedTaskId).carousel.length,
    [promotedTaskId, tasks],
  );

  const dateLabel = useMemo(() => formatTodayDate(new Date()), []);

  const scenario: GreetingScript = useMemo(() => {
    if (
      greetingScenarioIndex !== null &&
      GREETING_SCENARIOS[greetingScenarioIndex]
    ) {
      const explicit = GREETING_SCENARIOS[greetingScenarioIndex];
      return {
        line1: explicit.line1,
        bold: explicit.bold,
        grey: explicit.grey,
        tts: explicit.tts,
        tone: explicit.tone,
        lateNight: explicit.lateNight,
      };
    }

    const pack = getVoicePack(voiceSettings.packId);
    const packGreeting = pack.greeting(lateNightMode);
    const packTts = selectScriptText(packGreeting, voiceSettings.nativeScript);

    if (lateNightMode) {
      return {
        line1: 'Hey there.',
        bold: '11:47 pm.',
        grey: ' Still up.',
        tts: packTts,
        tone: voiceSettings.packId === 'gentle_only' ? 'gentle' : 'calm',
        lateNight: true,
      };
    }

    if (voiceSettings.packId === 'gentle_only') {
      return {
        line1: 'Hey there.',
        bold: 'One small thing',
        grey: ' at a time.',
        tts: packTts,
        tone: 'gentle',
        lateNight: false,
      };
    }

    if (carouselCount === 0) {
      return {
        line1: 'Evening.',
        bold: 'Suspiciously',
        grey: ' productive.',
        tts: '<happy>Evening. [LAUGH] Suspiciously productive today.',
        tone: 'calm',
        lateNight: false,
      };
    }

    if (voiceSettings.packId === 'hinglish_drama') {
      return {
        line1: 'Arey suno.',
        bold: 'Teen snooze.',
        grey: ' Waah.',
        tts: packTts,
        tone: 'roast',
        lateNight: false,
      };
    }

    if (voiceSettings.packId === 'tanglish_banter') {
      return {
        line1: 'Dei, vaanga.',
        bold: 'Moonu snooze.',
        grey: ' Semma.',
        tts: packTts,
        tone: 'roast',
        lateNight: false,
      };
    }

    return {
      line1: 'Hey there.',
      bold: 'We need',
      grey: ' to talk.',
      tts: '<angry>Hey there... [SIGH]</angry> We need to talk.',
      tone: 'roast',
      lateNight: false,
    };
  }, [
    carouselCount,
    greetingScenarioIndex,
    lateNightMode,
    voiceSettings.nativeScript,
    voiceSettings.packId,
  ]);

  const [phase, setPhase] = useState<'line1' | 'exit' | 'line2' | 'done'>(() =>
    prefersReducedMotion() ? 'done' : 'line1',
  );
  const [visibleCount, setVisibleCount] = useState<number>(() =>
    prefersReducedMotion() ? scenario.bold.length + scenario.grey.length : 0,
  );
  const [cursorLeft, setCursorLeft] = useState(0);

  const lineRef = useRef<HTMLDivElement | null>(null);
  const timersRef = useRef<number[]>([]);

  const clearTimers = useCallback(() => {
    for (const id of timersRef.current) {
      window.clearTimeout(id);
    }
    timersRef.current = [];
  }, []);

  const skipAnimation = useCallback(() => {
    clearTimers();
    setPhase('done');
    setVisibleCount(scenario.bold.length + scenario.grey.length);
  }, [clearTimers, scenario.bold.length, scenario.grey.length]);

  useEffect(() => {
    clearTimers();

    if (prefersReducedMotion()) {
      setPhase('done');
      setVisibleCount(scenario.bold.length + scenario.grey.length);
      return;
    }

    const l1Chars = Array.from(scenario.line1);
    const l2Full = scenario.bold + scenario.grey;
    const l2Chars = Array.from(l2Full);

    const rnd = (min: number, max: number) => min + Math.random() * (max - min);
    const pauseFor = (ch: string) => (ch === ',' || ch === '.' ? TIMING.pause : 0);

    const gaps1 = l1Chars.map(() => rnd(TIMING.min, TIMING.max));
    const gaps2 = l2Chars.map(() => rnd(TIMING.min, TIMING.max));

    let fixed = TIMING.hold + TIMING.feed + TIMING.fade;
    l1Chars.forEach((ch, idx) => {
      if (idx < l1Chars.length - 1) fixed += pauseFor(ch);
    });
    l2Chars.forEach((ch, idx) => {
      if (idx < l2Chars.length - 1) fixed += pauseFor(ch);
    });

    const totalRandom =
      gaps1.reduce((acc, n) => acc + n, 0) + gaps2.reduce((acc, n) => acc + n, 0);
    const scale = totalRandom > 0 ? Math.min(1, Math.max(0.25, (TIMING.budget - fixed) / totalRandom)) : 1;

    setPhase('line1');
    setVisibleCount(0);
    setCursorLeft(0);

    const schedule = (fn: () => void, ms: number) => {
      const id = window.setTimeout(fn, ms);
      timersRef.current.push(id);
    };

    let t = 0;
    l1Chars.forEach((ch, idx) => {
      t += gaps1[idx] * scale;
      const count = idx + 1;
      schedule(() => setVisibleCount(count), t);
      if (idx < l1Chars.length - 1) {
        t += pauseFor(ch);
      }
    });

    t += TIMING.hold;
    schedule(() => setPhase('exit'), t);

    t += TIMING.feed;
    schedule(() => {
      setPhase('line2');
      setVisibleCount(0);
      setCursorLeft(0);
    }, t);

    l2Chars.forEach((ch, idx) => {
      t += gaps2[idx] * scale;
      const count = idx + 1;
      schedule(() => setVisibleCount(count), t);
      if (idx < l2Chars.length - 1) {
        t += pauseFor(ch);
      }
    });

    schedule(() => setPhase('done'), t + 40);

    return () => {
      clearTimers();
    };
  }, [clearTimers, greetingReplayNonce, scenario]);

  useEffect(() => {
    const lineEl = lineRef.current;
    if (!lineEl || phase === 'done' || phase === 'exit') {
      return;
    }
    const lastChild = lineEl.lastElementChild as HTMLElement | null;
    if (!lastChild) {
      setCursorLeft(0);
      return;
    }
    setCursorLeft(lastChild.offsetLeft + lastChild.offsetWidth + 1);
  }, [phase, visibleCount]);

  const clipId = 'greeting';
  const isThisClip = activeClipId === clipId;
  const isLoading = isThisClip && audioStatus === 'loading';
  const isPlaying = isThisClip && audioStatus === 'playing';
  const isGentleVisual =
    scenario.tone === 'gentle' || voiceSettings.packId === 'gentle_only';

  const handleSpeak = () => {
    void speakClip({
      clipId,
      text: scenario.tts,
      toneMode: scenario.tone,
      lateNight: scenario.lateNight,
    });
  };

  const fullLine2 = scenario.bold + scenario.grey;
  const shownChars =
    phase === 'line1' || phase === 'exit'
      ? Array.from(scenario.line1).slice(0, visibleCount)
      : Array.from(fullLine2).slice(0, phase === 'done' ? fullLine2.length : visibleCount);

  const boldLength = Array.from(scenario.bold).length;
  const isLine2 = phase === 'line2' || phase === 'done';
  const cursorVisible = phase === 'line1' || phase === 'line2';

  return (
    <>
      <div className="meta">
        <span className="lab">{dateLabel}</span>
        <button
          type="button"
          className={`speak-mini${isLoading ? ' loading' : ''}${isPlaying ? ' playing' : ''}${
            isGentleVisual ? ' gentle-play' : ''
          }`}
          onClick={handleSpeak}
          aria-label="Speak greeting aloud"
          aria-pressed={isPlaying || isLoading}
        >
          <span className="eq" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          <span>{isLoading ? 'Loading' : isPlaying ? 'Playing' : 'Speak'}</span>
        </button>
      </div>

      <div
        className="greet"
        role="status"
        tabIndex={0}
        aria-label={fullLine2}
        onClick={skipAnimation}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            skipAnimation();
          }
        }}
      >
        <div
          ref={lineRef}
          className={`gr-ln${phase === 'exit' ? ' exit' : ''}`}
        >
          {shownChars.map((ch, idx) => {
            const cls = isLine2
              ? idx < boldLength
                ? 'gr-ch b'
                : 'gr-ch g'
              : 'gr-ch b';
            return (
              <span
                key={`${phase === 'line1' || phase === 'exit' ? 'l1' : 'l2'}-${idx}`}
                className={`${cls}${phase === 'done' ? ' no-anim' : ''}`}
              >
                {ch}
              </span>
            );
          })}
        </div>
        <span
          className={`gr-mk${cursorVisible ? ' on' : ''}`}
          style={{ left: `${cursorLeft}px` }}
          aria-hidden="true"
        />
      </div>
    </>
  );
}
