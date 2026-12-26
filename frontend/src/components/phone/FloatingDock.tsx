import { useRoastStore } from '../../core/store';

interface FloatingDockProps {
  onTodayTap?: () => void;
}

export function FloatingDock({ onTodayTap }: FloatingDockProps) {
  const activeView = useRoastStore((s) => s.activeView);
  const setActiveView = useRoastStore((s) => s.setActiveView);
  const setAddSheetOpen = useRoastStore((s) => s.setAddSheetOpen);

  const isTodayActive =
    activeView === 'today' || activeView === 'all' || activeView === 'group';

  return (
    <nav className="dock-wrap" aria-label="Main">
      <div className="tabbar-pill">
        <button
          type="button"
          aria-current={isTodayActive ? 'page' : undefined}
          onClick={() => {
            setActiveView('today');
            onTodayTap?.();
          }}
        >
          <svg
            width="22"
            height="22"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="8" />
            <circle cx="12" cy="12" r="1.5" fill="currentColor" />
          </svg>
          Today
        </button>

        <button
          type="button"
          aria-current={activeView === 'insights' ? 'page' : undefined}
          onClick={() => setActiveView('insights')}
        >
          <svg
            width="22"
            height="22"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M5 19v-6M12 19V5M19 19v-9" />
          </svg>
          Insights
        </button>

        <button
          type="button"
          aria-current={activeView === 'settings' ? 'page' : undefined}
          onClick={() => setActiveView('settings')}
        >
          <svg
            width="22"
            height="22"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
            <circle cx="16" cy="7" r="2" />
            <circle cx="10" cy="17" r="2" />
          </svg>
          Settings
        </button>
      </div>

      <button
        type="button"
        className="dock-add"
        aria-label="Add reminder"
        onClick={() => setAddSheetOpen(true)}
      >
        <svg
          width="22"
          height="22"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d="M12 5v14M5 12h14" />
        </svg>
      </button>
    </nav>
  );
}
