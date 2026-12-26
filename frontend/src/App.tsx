import { useCallback, useEffect, useRef, useState } from 'react';

import { bindBrowserStorageToStore } from './adapters/storage';
import { bindAudioPlayerToStore } from './adapters/ttsController';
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
  const health = useRoastStore((s) => s.health);
  const lastClip = useRoastStore((s) => s.lastClip);
  const lastPrism = useRoastStore((s) => s.lastPrism);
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

  const isLive = Boolean(health?.sarvam_key_configured);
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

        {/* RIGHT (Desktop >= 960px only): Phase 3 Harness Stage Slot */}
        <aside className="panel" aria-label="Bulbul v4 Pro Harness — Phase 3">
          <div className="phead">
            <span className={`badge${isLive ? ' live' : ''}`}>
              <i aria-hidden="true" />
              {isLive
                ? 'bulbul:v4-pro · Live FastAPI'
                : health
                  ? 'FastAPI Connected · Key Missing'
                  : 'FastAPI Offline'}
            </span>
            <h1>Bulbul v4 Pro Harness &mdash; Phase 3</h1>
            <p>
              Two-column desktop stage shell locked in. Interactive 12-tag sandbox,
              parallel multi-take comparator, Mayura 3-script A/B/C, and Markdown feedback
              exporter mount here in Phase 3.
            </p>
          </div>

          <section className="hcard">
            <div className="hcard-hd">
              <h2>Live Telemetry</h2>
              <span className="hmeta">
                {health?.streaming_enabled ? 'REST + HTTP stream' : 'REST /api/tts'}
              </span>
            </div>
            <div className="tel-grid">
              <div className="tel">
                <span>Latency</span>
                <strong>{lastClip ? `${Math.round(lastClip.latency_ms)} ms` : '-- ms'}</strong>
              </div>
              <div className="tel">
                <span>Take #</span>
                <strong>{lastClip ? `#${lastClip.take_number}` : '--'}</strong>
              </div>
              <div className="tel">
                <span>Tone</span>
                <strong>{lastClip ? lastClip.tone_mode.toUpperCase() : 'IDLE'}</strong>
              </div>
              <div className="tel">
                <span>Warnings</span>
                <strong
                  style={{
                    color: lastClip && lastClip.warnings.length > 0 ? '#F5B041' : '#F2F2F2',
                  }}
                >
                  {lastClip ? lastClip.warnings.length : 0}
                </strong>
              </div>
            </div>

            {lastClip ? (
              <>
                <div className="clip-box">
                  <div>{lastClip.script}</div>
                  <div className="clip-meta">
                    <span>
                      {lastClip.speaker} ({lastClip.language_code})
                    </span>
                    <span>req: {lastClip.request_id}</span>
                    <span>{lastClip.cached ? 'cached' : 'live'}</span>
                  </div>
                </div>
                {lastClip.warnings.length > 0 ? (
                  <div className="warn-banner">
                    warnings: {lastClip.warnings.join(' | ')}
                  </div>
                ) : null}
              </>
            ) : (
              <p className="hplaceholder-copy" style={{ marginTop: 10 }}>
                Tap Speak on the greeting, Play on a carousel card, preview in Add Sheet, or
                +1z on a task to audition <code>bulbul:v4-pro</code> and inspect live
                telemetry.
              </p>
            )}
          </section>

          <section className="hcard">
            <div className="hcard-hd">
              <h2>Sarvam Prism Safety Gate</h2>
              <span className="hmeta">distress_floor &ge; 0.35</span>
            </div>
            {lastPrism ? (
              <p className="hplaceholder-copy">
                Routed to <strong>{lastPrism.routed_state.toUpperCase()}</strong> &middot;
                distress {Math.round(lastPrism.distress_floor.noul * 100)}% &middot;
                {lastPrism.safety_override_triggered
                  ? ' Safety override forced Gentle mode (--t: 0).'
                  : ` bucket ${lastPrism.excuse_bucket.choice} (${Math.round(
                      lastPrism.excuse_bucket.confidence * 100,
                    )}%).`}
              </p>
            ) : (
              <ul className="hplaceholder-list">
                <li>
                  Voice &amp; Settings Deck <span>Phase 3</span>
                </li>
                <li>
                  12-Tag Sandbox &amp; Multi-Take A/B/C <span>Phase 3</span>
                </li>
                <li>
                  Mayura 3-Script &amp; Whisper Matrix <span>Phase 3</span>
                </li>
                <li>
                  Feedback Log &amp; .md Export <span>Phase 3</span>
                </li>
              </ul>
            )}
          </section>
        </aside>
      </main>
    </div>
  );
}

export default App;
