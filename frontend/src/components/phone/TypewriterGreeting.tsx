import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { audioPlayer } from '../../adapters/audioPlayer';
import {
  claimBriefingSessionAutoplay,
  fetchAndCacheBriefing,
  isBriefingAutoplaySuppressed,
  speakClip,
  unlockAudioForGesture,
} from '../../adapters/ttsController';
import { useLiveClock } from '../../adapters/useLiveClock';
import {
  buildBriefingCacheKey,
  buildBriefingRequestFromState,
  buildLocalBriefing,
  pickNextGreetingIndex,
} from '../../core/greetingDeck';
import { useRoastStore } from '../../core/store';
import {
  formatHeaderDate,
  getTimeOfDayBucket,
} from '../../core/timeMapping';
import type { ToneMode } from '../../core/types';
import { GREETING_SCENARIOS } from '../../core/voicePacks';

interface ActiveGreetingDisplay {
  line1: string;
  bold: string;
  grey: string;
  tts: string;
  tone: ToneMode;
  lateNight: boolean;
  clipId: 'greeting' | 'briefing';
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

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function hasPendingNudgeQueryParam(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  return new URLSearchParams(window.location.search).has('nudge');
}

export function TypewriterGreeting() {
  const tasks = useRoastStore((s) => s.tasks);
  const tasksLoaded = useRoastStore((s) => s.tasksLoaded);
  const habits = useRoastStore((s) => s.habits);
  const insights = useRoastStore((s) => s.insights);
  const promotedTaskId = useRoastStore((s) => s.promotedTaskId);
  const livingCard = useRoastStore((s) => s.livingCard);
  const voiceSettings = useRoastStore((s) => s.voiceSettings);
  const lateNightMode = useRoastStore((s) => s.lateNightMode);
  const greetingScenarioIndex = useRoastStore((s) => s.greetingScenarioIndex);
  const greetingReplayNonce = useRoastStore((s) => s.greetingReplayNonce);
  const briefingCache = useRoastStore((s) => s.briefingCache);
  const briefingUnlockPending = useRoastStore((s) => s.briefingUnlockPending);
  const setBriefingUnlockPending = useRoastStore((s) => s.setBriefingUnlockPending);
  const audioStatus = useRoastStore((s) => s.audioStatus);
  const activeClipId = useRoastStore((s) => s.activeClipId);

  const { nowMs, tzOffsetMinutes } = useLiveClock();

  const pinnedId =
    livingCard.state !== 'IDLE' && livingCard.activeTaskId
      ? livingCard.activeTaskId
      : promotedTaskId;

  const dateLabel = useMemo(
    () => formatHeaderDate(nowMs, tzOffsetMinutes),
    [nowMs, tzOffsetMinutes],
  );
  const timeOfDay = useMemo(
    () => getTimeOfDayBucket(nowMs, tzOffsetMinutes),
    [nowMs, tzOffsetMinutes],
  );

  const briefingRequest = useMemo(
    () =>
      buildBriefingRequestFromState({
        tasks,
        habits,
        insights,
        voiceSettings,
        nowMs,
        tzOffsetMinutes,
        pinnedId,
        lateNightMode,
      }),
    [
      habits,
      insights,
      lateNightMode,
      nowMs,
      pinnedId,
      tasks,
      tzOffsetMinutes,
      voiceSettings,
    ],
  );

  const cacheKey = useMemo(
    () => buildBriefingCacheKey(briefingRequest),
    [briefingRequest],
  );

  const localBriefing = useMemo(
    () => buildLocalBriefing(briefingRequest),
    [briefingRequest],
  );

  const cachedBriefing = briefingCache[cacheKey] ?? null;
  const activeBriefing = cachedBriefing ?? localBriefing;

  // Cycle index across greetings[] (resets to 0 on cacheKey change or initial AI upgrade)
  const [greetingIndex, setGreetingIndex] = useState(0);
  const [localCycleNonce, setLocalCycleNonce] = useState(0);
  const userCycledRef = useRef(false);
  const prevCacheKeyRef = useRef(cacheKey);
  const prevHadCachedRef = useRef(Boolean(cachedBriefing));

  useEffect(() => {
    if (prevCacheKeyRef.current !== cacheKey) {
      prevCacheKeyRef.current = cacheKey;
      prevHadCachedRef.current = Boolean(cachedBriefing);
      userCycledRef.current = false;
      setGreetingIndex(0);
      return;
    }
    const hadCached = prevHadCachedRef.current;
    const hasCached = Boolean(cachedBriefing);
    if (!hadCached && hasCached) {
      prevHadCachedRef.current = true;
      // Sync opening line to greetings[0] when POST /api/briefing resolves on initial open
      if (!userCycledRef.current) {
        setGreetingIndex(0);
      }
    }
  }, [cacheKey, cachedBriefing]);

  const effectiveLateNight = lateNightMode || timeOfDay === 'late_night';
  const isBriefingGentle =
    briefingRequest.gentle_mode || voiceSettings.packId === 'gentle_only';
  const allZeroSnooze =
    briefingRequest.carousel_tasks.length > 0 &&
    briefingRequest.carousel_tasks.every((t) => t.snooze_count === 0);

  const briefingTone: ToneMode = isBriefingGentle
    ? 'gentle'
    : briefingRequest.carousel_tasks.length === 0 || allZeroSnooze
      ? 'calm'
      : 'roast';

  // Fetch POST /api/briefing once per uncached cacheKey (deduplicated across StrictMode)
  // and fire one-shot app-open voice briefing playback when eligible.
  const latestReqRef = useRef(briefingRequest);
  latestReqRef.current = briefingRequest;
  const latestLocalBriefingRef = useRef(localBriefing);
  latestLocalBriefingRef.current = localBriefing;

  useEffect(() => {
    if (!tasksLoaded || greetingScenarioIndex !== null) {
      return;
    }

    let cancelled = false;
    const reqSnapshot = latestReqRef.current;
    const fallbackSnapshot = latestLocalBriefingRef.current;

    const run = async () => {
      const resolved =
        useRoastStore.getState().briefingCache[cacheKey] ??
        (await fetchAndCacheBriefing(cacheKey, reqSnapshot));

      if (cancelled) {
        return;
      }

      const briefingToPlay = resolved ?? fallbackSnapshot;
      if (!briefingToPlay.spoken_briefing.trim()) {
        return;
      }

      // Skip autoplay if a Living Card is active (e.g. cold-launch push nudge),
      // URL carries ?nudge=, session nudge suppressed briefing, or Harness scenario is active.
      const stateNow = useRoastStore.getState();
      if (
        stateNow.livingCard.state !== 'IDLE' ||
        stateNow.greetingScenarioIndex !== null ||
        hasPendingNudgeQueryParam() ||
        isBriefingAutoplaySuppressed()
      ) {
        return;
      }

      if (!claimBriefingSessionAutoplay()) {
        return;
      }

      const tone: ToneMode =
        reqSnapshot.gentle_mode || stateNow.voiceSettings.packId === 'gentle_only'
          ? 'gentle'
          : reqSnapshot.carousel_tasks.length === 0 ||
              reqSnapshot.carousel_tasks.every((t) => t.snooze_count === 0)
            ? 'calm'
            : 'roast';

      void speakClip({
        clipId: 'briefing',
        text: briefingToPlay.spoken_briefing,
        toneMode: tone,
        lateNight: effectiveLateNight && !reqSnapshot.gentle_mode,
        scenario: 'app_open_briefing',
        silentAutoplayFail: true,
        onAutoplayBlocked: () => {
          useRoastStore.getState().setBriefingUnlockPending(true);
        },
      });
    };

    void run();

    return () => {
      cancelled = true;
    };
  }, [cacheKey, effectiveLateNight, greetingScenarioIndex, tasksLoaded]);

  const display: ActiveGreetingDisplay = useMemo(() => {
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
        clipId: 'greeting',
      };
    }

    const pairs = activeBriefing.greetings;
    const safeIdx =
      pairs.length > 0 ? ((greetingIndex % pairs.length) + pairs.length) % pairs.length : 0;
    const activePair = pairs[safeIdx] ?? { lead: 'Hey.', tail: ' Ready?' };

    const salutation =
      timeOfDay === 'morning'
        ? 'Morning.'
        : timeOfDay === 'afternoon'
          ? 'Afternoon.'
          : timeOfDay === 'evening'
            ? 'Evening.'
            : 'Still up?';

    return {
      line1: salutation,
      bold: activePair.lead,
      grey: activePair.tail,
      tts: activeBriefing.spoken_briefing,
      tone: briefingTone,
      lateNight: effectiveLateNight && !isBriefingGentle,
      clipId: 'briefing',
    };
  }, [
    activeBriefing.greetings,
    activeBriefing.spoken_briefing,
    briefingTone,
    effectiveLateNight,
    greetingIndex,
    greetingScenarioIndex,
    isBriefingGentle,
    timeOfDay,
  ]);

  const [phase, setPhase] = useState<'line1' | 'exit' | 'line2' | 'done'>(() =>
    prefersReducedMotion() ? 'done' : 'line1',
  );
  const [visibleCount, setVisibleCount] = useState<number>(() =>
    prefersReducedMotion() ? display.bold.length + display.grey.length : 0,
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
    setVisibleCount(Array.from(display.bold + display.grey).length);
  }, [clearTimers, display.bold, display.grey]);

  // Animate typewriter when active pair text or replay nonces change
  const displayKey = `${display.line1}|${display.bold}|${display.grey}`;
  const isTapCycleRef = useRef(false);

  useEffect(() => {
    clearTimers();

    const l2Full = display.bold + display.grey;
    const l2Chars = Array.from(l2Full);

    if (prefersReducedMotion()) {
      setPhase('done');
      setVisibleCount(l2Chars.length);
      isTapCycleRef.current = false;
      return;
    }

    const skipLine1 = isTapCycleRef.current;
    isTapCycleRef.current = false;

    const l1Chars = skipLine1 ? [] : Array.from(display.line1);
    const rnd = (min: number, max: number) => min + Math.random() * (max - min);
    const pauseFor = (ch: string) => (ch === ',' || ch === '.' ? TIMING.pause : 0);

    const gaps1 = l1Chars.map(() => rnd(TIMING.min, TIMING.max));
    const gaps2 = l2Chars.map(() => rnd(TIMING.min, TIMING.max));

    let fixed = skipLine1 ? 0 : TIMING.hold + TIMING.feed + TIMING.fade;
    l1Chars.forEach((ch, idx) => {
      if (idx < l1Chars.length - 1) fixed += pauseFor(ch);
    });
    l2Chars.forEach((ch, idx) => {
      if (idx < l2Chars.length - 1) fixed += pauseFor(ch);
    });

    const totalRandom =
      gaps1.reduce((acc, n) => acc + n, 0) + gaps2.reduce((acc, n) => acc + n, 0);
    const budget = skipLine1 ? 950 : TIMING.budget;
    const scale =
      totalRandom > 0
        ? Math.min(1, Math.max(0.25, (budget - fixed) / totalRandom))
        : 1;

    setPhase(skipLine1 ? 'line2' : 'line1');
    setVisibleCount(0);
    setCursorLeft(0);

    const schedule = (fn: () => void, ms: number) => {
      const id = window.setTimeout(fn, ms);
      timersRef.current.push(id);
    };

    let t = 0;
    if (!skipLine1) {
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
    }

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
  }, [
    clearTimers,
    display.bold,
    display.grey,
    display.line1,
    displayKey,
    greetingReplayNonce,
    localCycleNonce,
  ]);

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

  const isRoastPreviewClip = Boolean(activeClipId?.startsWith('roast-preview:'));
  const isThisOrCardClip =
    activeClipId === display.clipId ||
    activeClipId === 'briefing' ||
    activeClipId === 'greeting' ||
    isRoastPreviewClip;
  const isLoading = isThisOrCardClip && audioStatus === 'loading';
  const isPlaying = isThisOrCardClip && audioStatus === 'playing';
  const isReadyToUnlock = briefingUnlockPending && !isLoading && !isPlaying;
  const isGentleVisual =
    display.tone === 'gentle' || voiceSettings.packId === 'gentle_only';

  const triggerSpeakBriefing = useCallback(() => {
    setBriefingUnlockPending(false);

    if (
      (isThisOrCardClip && (audioStatus === 'loading' || audioStatus === 'playing'))
    ) {
      audioPlayer.stop();
      return;
    }

    // Synchronously unlock iOS Safari audio inside the user gesture BEFORE awaiting /api/tts
    unlockAudioForGesture();

    void speakClip({
      clipId: display.clipId,
      text: display.tts,
      toneMode: display.tone,
      lateNight: display.lateNight,
      scenario:
        display.clipId === 'briefing' ? 'app_open_briefing' : 'greeting_scenario',
    });
  }, [
    audioStatus,
    display.clipId,
    display.lateNight,
    display.tone,
    display.tts,
    isThisOrCardClip,
    setBriefingUnlockPending,
  ]);

  const handleGreetTap = useCallback(() => {
    if (briefingUnlockPending) {
      // Single tap unlocks audio in this gesture and plays the full spoken briefing
      unlockAudioForGesture();
      setBriefingUnlockPending(false);
      if (phase !== 'done') {
        skipAnimation();
      }
      void speakClip({
        clipId: display.clipId,
        text: display.tts,
        toneMode: display.tone,
        lateNight: display.lateNight,
        scenario: 'app_open_briefing',
      });
      return;
    }

    if (phase !== 'done') {
      skipAnimation();
      return;
    }

    if (greetingScenarioIndex !== null) {
      return;
    }

    const total = activeBriefing.greetings.length;
    if (total > 1) {
      userCycledRef.current = true;
      isTapCycleRef.current = true;
      setGreetingIndex((prev) => pickNextGreetingIndex(prev, total));
      setLocalCycleNonce((n) => n + 1);
    }
  }, [
    activeBriefing.greetings.length,
    briefingUnlockPending,
    display.clipId,
    display.lateNight,
    display.tone,
    display.tts,
    greetingScenarioIndex,
    phase,
    setBriefingUnlockPending,
    skipAnimation,
  ]);

  const fullLine2 = display.bold + display.grey;
  const shownChars =
    phase === 'line1' || phase === 'exit'
      ? Array.from(display.line1).slice(0, visibleCount)
      : Array.from(fullLine2).slice(
          0,
          phase === 'done' ? Array.from(fullLine2).length : visibleCount,
        );

  const boldLength = Array.from(display.bold).length;
  const isLine2 = phase === 'line2' || phase === 'done';
  const cursorVisible = phase === 'line1' || phase === 'line2';

  const speakLabel = isLoading
    ? 'Loading'
    : isPlaying
      ? 'Playing'
      : isReadyToUnlock
        ? 'Listen'
        : 'Speak';

  return (
    <>
      <div className="meta">
        <span className="lab">{dateLabel}</span>
        <button
          type="button"
          className={`speak-mini${isLoading ? ' loading' : ''}${isPlaying ? ' playing' : ''}${
            isReadyToUnlock ? ' ready' : ''
          }${isGentleVisual ? ' gentle-play' : ''}`}
          onClick={triggerSpeakBriefing}
          aria-label={
            isReadyToUnlock
              ? 'Tap to hear spoken briefing'
              : 'Speak briefing aloud'
          }
          aria-pressed={isPlaying || isLoading}
        >
          <span className="eq" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          <span>{speakLabel}</span>
        </button>
      </div>

      <div
        className="greet"
        role="status"
        tabIndex={0}
        aria-label={fullLine2}
        onClick={handleGreetTap}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleGreetTap();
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
