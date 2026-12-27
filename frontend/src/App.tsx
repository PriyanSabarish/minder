import { useCallback, useEffect, useRef, useState } from 'react';

import { bindBrowserStorageToStore } from './adapters/storage';
import { bindAudioPlayerToStore } from './adapters/ttsController';
import { HarnessPanel } from './components/harness/HarnessPanel';
import { AddSheet } from './components/phone/AddSheet';
import { AllRemindersView } from './components/phone/AllRemindersView';
import { FloatingDock } from './components/phone/FloatingDock';
import { GroupView } from './components/phone/GroupView';
import { HabitsSection } from './components/phone/HabitsSection';
import { InsightsView } from './components/phone/InsightsView';
import { ProblemCarousel } from './components/phone/ProblemCarousel';
import { RemindersList } from './components/phone/RemindersList';
import { SettingsView } from './components/phone/SettingsView';
import { TypewriterGreeting } from './components/phone/TypewriterGreeting';
import { useRoastStore } from './core/store';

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
  const toastMessage = useRoastStore((s) => s.toastMessage);
  const setToast = useRoastStore((s) => s.setToast);
  const bootstrapApp = useRoastStore((s) => s.bootstrapApp);

  const todayScrollRef = useRef<HTMLDivElement | null>(null);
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

  const scrollTodayToTop = useCallback(() => {
    const el = todayScrollRef.current;
    if (!el) {
      return;
    }
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollTo({ top: 0, behavior: reduced ? 'auto' : 'smooth' });
  }, []);

  const isTodayPushed = activeView === 'all' || activeView === 'group';
  const showDesktopHarness = isDesktop && harnessOpen;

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
                  <div className="island" aria-hidden="true" />
                  <div className="homebar" aria-hidden="true" />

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
