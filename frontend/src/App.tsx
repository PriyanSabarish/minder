import { useCallback, useEffect, useRef, useState } from 'react';

import {
  ackPendingNudge,
  clearAppBadge,
  fetchPendingNudge,
  registerServiceWorker,
} from './adapters/pushClient';
import { bindBrowserStorageToStore } from './adapters/storage';
import {
  bindAudioPlayerToStore,
  launchLivingCard,
  suppressBriefingSessionAutoplay,
} from './adapters/ttsController';
import { useLiveClock } from './adapters/useLiveClock';
import { HarnessPanel } from './components/harness/HarnessPanel';
import { AddSheet } from './components/phone/AddSheet';
import { AllRemindersView } from './components/phone/AllRemindersView';
import { FloatingDock } from './components/phone/FloatingDock';
import { GroupView } from './components/phone/GroupView';
import { HabitsSection } from './components/phone/HabitsSection';
import { InsightsView } from './components/phone/InsightsView';
import { MomBanner } from './components/phone/MomBanner';
import { ProblemCarousel } from './components/phone/ProblemCarousel';
import { RemindersList } from './components/phone/RemindersList';
import { SettingsView } from './components/phone/SettingsView';
import { TypewriterGreeting } from './components/phone/TypewriterGreeting';
import { isTaskNudgeWindowReached, parseIsoTimestamp } from './core/ordering';
import { useRoastStore } from './core/store';
import { getVoicePack } from './core/voicePacks';

const DEVICE_WIDTH = 422;
const DEVICE_HEIGHT = 868;
const DESKTOP_BREAKPOINT = 960;
const HARNESS_STORAGE_KEY = 'minder.harnessOpen';

function isCleanCaptureMode(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  return new URLSearchParams(window.location.search).get('clean') === '1';
}

function readInitialHarnessOpen(cleanMode: boolean): boolean {
  if (cleanMode) {
    return false;
  }
  if (typeof window === 'undefined') {
    return true;
  }
  try {
    const stored = window.localStorage.getItem(HARNESS_STORAGE_KEY);
    if (stored === 'false') {
      return false;
    }
    if (stored === 'true') {
      return true;
    }
  } catch {
    // Ignore storage read errors in restricted environments.
  }
  return true;
}

function isEditableElement(el: Element | null): boolean {
  if (!(el instanceof HTMLElement)) {
    return false;
  }
  const tag = el.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    el.isContentEditable
  );
}

function computeDesktopScale(harnessOpen: boolean): number {
  if (typeof window === 'undefined' || window.innerWidth < DESKTOP_BREAKPOINT) {
    return 1;
  }
  const availW = harnessOpen
    ? Math.min(DEVICE_WIDTH, window.innerWidth - 440)
    : Math.min(DEVICE_WIDTH, window.innerWidth - 64);
  const availH = window.innerHeight - (harnessOpen ? 48 : 64);
  return Math.max(0.55, Math.min(1, availW / DEVICE_WIDTH, availH / DEVICE_HEIGHT));
}

export function App() {
  const activeView = useRoastStore((s) => s.activeView);
  const tasks = useRoastStore((s) => s.tasks);
  const voiceSettings = useRoastStore((s) => s.voiceSettings);
  const livingCard = useRoastStore((s) => s.livingCard);
  const toastMessage = useRoastStore((s) => s.toastMessage);
  const setToast = useRoastStore((s) => s.setToast);
  const bootstrapApp = useRoastStore((s) => s.bootstrapApp);
  const promoteTaskToCarousel = useRoastStore((s) => s.promoteTaskToCarousel);
  const showMomBanner = useRoastStore((s) => s.showMomBanner);

  const { nowMs } = useLiveClock();
  const todayScrollRef = useRef<HTMLDivElement | null>(null);
  const lastHandledNudgeRef = useRef<{ taskId: string; at: number } | null>(null);
  const seenDueKeysRef = useRef<Set<string>>(new Set());
  const seenTaskIdsRef = useRef<Set<string>>(new Set());
  const dueWatcherInitializedRef = useRef<boolean>(false);
  const [cleanMode] = useState<boolean>(() => isCleanCaptureMode());
  const [harnessOpen, setHarnessOpen] = useState<boolean>(() =>
    readInitialHarnessOpen(isCleanCaptureMode()),
  );
  const [desktopScale, setDesktopScale] = useState<number>(() =>
    computeDesktopScale(readInitialHarnessOpen(isCleanCaptureMode())),
  );
  const [isDesktop, setIsDesktop] = useState<boolean>(
    () => typeof window !== 'undefined' && window.innerWidth >= DESKTOP_BREAKPOINT,
  );
  const [displayedToast, setDisplayedToast] = useState<string>('');

  // Boot wiring: bind localStorage & audioPlayer to Zustand, then load /api/health + /api/tasks
  useEffect(() => {
    bindBrowserStorageToStore();
    const unbindAudio = bindAudioPlayerToStore();
    void bootstrapApp();
    return () => {
      unbindAudio();
    };
  }, [bootstrapApp]);

  // Persist harness toggle state in localStorage (skip overwriting in ?clean=1 capture mode)
  useEffect(() => {
    if (cleanMode || typeof window === 'undefined') {
      return;
    }
    try {
      window.localStorage.setItem(HARNESS_STORAGE_KEY, String(harnessOpen));
    } catch {
      // Ignore storage write errors in restricted environments.
    }
  }, [cleanMode, harnessOpen]);

  // Responsive shell resize tracking
  useEffect(() => {
    const onResize = () => {
      const desktop = window.innerWidth >= DESKTOP_BREAKPOINT;
      setIsDesktop(desktop);
      setDesktopScale(desktop ? computeDesktopScale(harnessOpen) : 1);
    };
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [harnessOpen]);

  // Shift + H keyboard shortcut toggles Desktop Harness (works even in ?clean=1 mode)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        !e.shiftKey ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        (e.key !== 'H' && e.key !== 'h')
      ) {
        return;
      }
      if (isEditableElement(document.activeElement)) {
        return;
      }
      e.preventDefault();
      setHarnessOpen((prev) => !prev);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Auto-dismiss toast after 2.8s while keeping text populated during opacity fade-out
  useEffect(() => {
    if (!toastMessage) {
      return;
    }
    setDisplayedToast(toastMessage);
    const timer = window.setTimeout(() => setToast(null), 2800);
    return () => window.clearTimeout(timer);
  }, [setToast, toastMessage]);

  // Foreground due-time watcher on every 15s live clock tick:
  // - Pre-seeds seenDueKeys on initial load (and skips pre-overdue reset items >2m old)
  //   so booting or resetting does not spam banners for existing overdue cards.
  // - Honors boomerang-safe isTaskNudgeWindowReached (first_nudge_minutes only at snooze_count === 0).
  // - Rescheduling changes `${task.id}|${task.due_at}`, naturally re-arming the trigger.
  useEffect(() => {
    if (tasks.length === 0) {
      return;
    }
    const seenKeys = seenDueKeysRef.current;
    const seenIds = seenTaskIdsRef.current;

    if (!dueWatcherInitializedRef.current) {
      for (const task of tasks) {
        seenIds.add(task.id);
        if (
          task.status === 'open' &&
          task.carousel_state !== 'muted' &&
          task.due_at &&
          isTaskNudgeWindowReached(task, nowMs)
        ) {
          seenKeys.add(`${task.id}|${task.due_at}`);
        }
      }
      dueWatcherInitializedRef.current = true;
      return;
    }

    let newlyDueTask = null;
    for (const task of tasks) {
      const isNewId = !seenIds.has(task.id);
      seenIds.add(task.id);

      if (
        task.status !== 'open' ||
        task.carousel_state === 'muted' ||
        !task.due_at ||
        !isTaskNudgeWindowReached(task, nowMs)
      ) {
        continue;
      }

      const key = `${task.id}|${task.due_at}`;
      if (seenKeys.has(key)) {
        continue;
      }

      // Skip already-stale overdue items arriving from a fresh seed/reset (>2m past trigger)
      const dueMs = parseIsoTimestamp(task.due_at);
      const effectiveLeadMs =
        task.snooze_count === 0 ? Math.max(0, task.first_nudge_minutes ?? 0) * 60_000 : 0;
      const triggerMs = dueMs !== null ? dueMs - effectiveLeadMs : nowMs;
      if (isNewId && nowMs - triggerMs > 120_000) {
        seenKeys.add(key);
        continue;
      }

      seenKeys.add(key);
      if (!newlyDueTask) {
        newlyDueTask = task;
      }
    }

    if (!newlyDueTask) {
      return;
    }

    promoteTaskToCarousel(newlyDueTask.id);
    const pack = getVoicePack(voiceSettings.packId);
    const isGentle =
      newlyDueTask.gentle_mode ||
      newlyDueTask.roast_level === 'gentle' ||
      voiceSettings.packId === 'gentle_only';
    const isCalmReminder = !isGentle && newlyDueTask.snooze_count === 0;

    showMomBanner({
      taskId: newlyDueTask.id,
      eyebrow: isGentle
        ? 'Minder · Gentle check-in'
        : isCalmReminder
          ? 'Minder · Reminder'
          : `Minder · ${newlyDueTask.snooze_count}x snoozed`,
      title: newlyDueTask.title,
      teaser: isGentle
        ? pack.carouselReply('gentle').ui
        : isCalmReminder
          ? pack.calmPreview(newlyDueTask.title, null).ui
          : pack.roastPreview(newlyDueTask.title, newlyDueTask.roast_level).ui,
      tone: isGentle ? 'gentle' : isCalmReminder ? 'reminder' : 'roast',
    });
  }, [nowMs, promoteTaskToCarousel, showMomBanner, tasks, voiceSettings.packId]);

  const scrollTodayToTop = useCallback(() => {
    const el = todayScrollRef.current;
    if (!el) {
      return;
    }
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollTo({ top: 0, behavior: reduced ? 'auto' : 'smooth' });
  }, []);

  const handleIncomingNudge = useCallback(
    async (taskId: string) => {
      const cleanedId = taskId.trim();
      if (!cleanedId) {
        return;
      }
      const now = Date.now();
      const prev = lastHandledNudgeRef.current;
      if (prev && prev.taskId === cleanedId && now - prev.at < 2500) {
        return;
      }
      lastHandledNudgeRef.current = { taskId: cleanedId, at: now };

      // Suppress app-open briefing autoplay BEFORE stripping ?nudge= from URL
      suppressBriefingSessionAutoplay();

      // Strip ?nudge= query param while preserving any other params (e.g. ?clean=1)
      if (typeof window !== 'undefined') {
        const url = new URL(window.location.href);
        if (url.searchParams.has('nudge')) {
          url.searchParams.delete('nudge');
          const nextSearch = url.searchParams.toString();
          const nextUrl = `${url.pathname}${nextSearch ? `?${nextSearch}` : ''}${url.hash}`;
          window.history.replaceState(null, '', nextUrl);
        }
      }

      // Land directly on the normal Today screen with the nudged card pinned at 1/N (no scrim)
      useRoastStore.getState().setActiveView('today', null);
      void ackPendingNudge();
      void clearAppBadge();
      scrollTodayToTop();
      await launchLivingCard(cleanedId, { spotlight: false });
      window.requestAnimationFrame(() => scrollTodayToTop());
    },
    [scrollTodayToTop],
  );

  // Register Service Worker + handle 3 cold-launch/deep-link nudge triggers:
  // (1) ?nudge=<task_id> query param, (2) SW postMessage OPEN_NUDGE,
  // (3) GET /api/push/pending-nudge on mount AND when tab becomes visible.
  useEffect(() => {
    void registerServiceWorker();

    const checkPendingNudge = async () => {
      try {
        const pending = await fetchPendingNudge();
        if (pending.task_id) {
          await handleIncomingNudge(pending.task_id);
        }
      } catch {
        // Non-fatal if offline.
      }
    };

    const queryNudge =
      typeof window !== 'undefined'
        ? new URLSearchParams(window.location.search).get('nudge')
        : null;

    if (queryNudge) {
      suppressBriefingSessionAutoplay();
      void handleIncomingNudge(queryNudge);
    } else {
      void checkPendingNudge();
    }

    const onSwMessage = (event: MessageEvent) => {
      const data = event.data as {
        type?: unknown;
        taskId?: unknown;
        title?: unknown;
        body?: unknown;
      } | null;
      if (!data) {
        return;
      }
      // User tapped OS notification -> launch Spotlight Living Card directly (no double-tap)
      if (data.type === 'OPEN_NUDGE' && typeof data.taskId === 'string') {
        void handleIncomingNudge(data.taskId);
        return;
      }
      // Push arrived while app is already visible in foreground -> drop Mom Banner
      if (data.type === 'PUSH_RECEIVED' && typeof data.taskId === 'string') {
        const task = useRoastStore
          .getState()
          .tasks.find((t) => t.id === data.taskId);
        showMomBanner({
          taskId: data.taskId,
          eyebrow:
            typeof data.title === 'string' && data.title.trim()
              ? data.title.trim()
              : 'Minder · Nudge',
          title: task?.title ?? 'Reminder waiting',
          teaser:
            typeof data.body === 'string' && data.body.trim()
              ? data.body.trim()
              : 'Tap to answer your reminder.',
        });
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void checkPendingNudge();
      }
    };

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', onSwMessage);
    }
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.removeEventListener('message', onSwMessage);
      }
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [handleIncomingNudge, showMomBanner]);

  const isTodayPushed = activeView === 'all' || activeView === 'group';
  const showDesktopHarness = isDesktop && harnessOpen;
  const isMicLive = livingCard.state === 'LISTENING';

  return (
    <div className={`app-root${isDesktop && !harnessOpen ? ' harness-closed' : ''}`}>
      {isDesktop && !cleanMode ? (
        <button
          type="button"
          className="harness-toggle"
          aria-pressed={harnessOpen}
          title="Toggle Desktop Harness (Shift+H)"
          onClick={() => setHarnessOpen((prev) => !prev)}
        >
          <svg
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <rect x="3" y="4" width="18" height="16" rx="3" />
            <path d="M14 4v16" />
          </svg>
          <span>{harnessOpen ? 'Hide Harness' : 'Show Harness'}</span>
        </button>
      ) : null}

      <main className="stage">
        {/* LEFT (Desktop) / CENTERED (Harness Hidden) / FULL-SCREEN PWA (Mobile < 960px) */}
        <div className="phone-col">
          <div
            className="fit"
            style={
              isDesktop
                ? {
                    width: `${Math.round(DEVICE_WIDTH * desktopScale)}px`,
                    height: `${Math.round(DEVICE_HEIGHT * desktopScale)}px`,
                  }
                : undefined
            }
          >
            <div
              className="device"
              style={
                isDesktop
                  ? { transform: `scale(${desktopScale})` }
                  : undefined
              }
            >
              <div className="side" style={{ left: 1, top: 150, height: 30 }} aria-hidden="true" />
              <div className="side" style={{ left: 1, top: 214, height: 56 }} aria-hidden="true" />
              <div className="side" style={{ left: 1, top: 284, height: 56 }} aria-hidden="true" />
              <div className="side" style={{ left: 418, top: 250, height: 92 }} aria-hidden="true" />

              <div className="bezel">
                <div className="screen">
                  <div className="island" aria-hidden="true">
                    <span className={`island-dot${isMicLive ? ' on' : ''}`} />
                  </div>
                  <div className="homebar" aria-hidden="true" />

                  <MomBanner />

                  {/* TODAY VIEW */}
                  <section
                    className={`view${isTodayPushed ? ' push' : ''}`}
                    aria-label="Today"
                  >
                    <div className="scroll" ref={todayScrollRef}>
                      <TypewriterGreeting />
                      <ProblemCarousel deviceScale={desktopScale} />
                      <RemindersList onTaskPromoted={scrollTodayToTop} />
                      <HabitsSection />
                    </div>
                  </section>

                  {/* PUSH & TAB VIEWS */}
                  <AllRemindersView active={activeView === 'all'} />
                  <GroupView active={activeView === 'group'} />
                  <InsightsView active={activeView === 'insights'} />
                  <SettingsView active={activeView === 'settings'} />

                  {/* ADD REMINDER MODAL SHEET */}
                  <AddSheet />

                  <div className="topmask" aria-hidden="true" />
                  <div className="edfade" aria-hidden="true" />

                  <FloatingDock onTodayTap={scrollTodayToTop} />

                  <div
                    className={`toast${toastMessage ? ' show' : ''}`}
                    role="status"
                    aria-live="polite"
                  >
                    {displayedToast}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* RIGHT (Desktop >= 960px when open; zero harness DOM on mobile or when hidden) */}
        {showDesktopHarness ? <HarnessPanel /> : null}
      </main>
    </div>
  );
}

export default App;
