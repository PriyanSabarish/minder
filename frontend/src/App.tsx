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

function computeDesktopScale(): number {
  if (typeof window === 'undefined' || window.innerWidth < DESKTOP_BREAKPOINT) {
    return 1;
  }
  const availW = Math.min(DEVICE_WIDTH, window.innerWidth - 440);
  const availH = window.innerHeight - 48;
  return Math.max(0.55, Math.min(1, availW / DEVICE_WIDTH, availH / DEVICE_HEIGHT));
}

export function App() {
  const activeView = useRoastStore((s) => s.activeView);
  const toastMessage = useRoastStore((s) => s.toastMessage);
  const setToast = useRoastStore((s) => s.setToast);
  const bootstrapApp = useRoastStore((s) => s.bootstrapApp);

  const todayScrollRef = useRef<HTMLDivElement | null>(null);
  const [desktopScale, setDesktopScale] = useState<number>(() => computeDesktopScale());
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

  // Responsive shell resize tracking
  useEffect(() => {
    const onResize = () => {
      const desktop = window.innerWidth >= DESKTOP_BREAKPOINT;
      setIsDesktop(desktop);
      setDesktopScale(desktop ? computeDesktopScale() : 1);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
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

  return (
    <div className="app-root">
      <main className="stage">
        {/* LEFT (Desktop) / FULL-SCREEN STANDALONE PWA (Mobile < 960px) */}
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

        {/* RIGHT (Desktop >= 960px strictly; zero harness DOM on mobile < 960px) */}
        {isDesktop ? <HarnessPanel /> : null}
      </main>
    </div>
  );
}

export default App;
