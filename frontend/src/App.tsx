import type { ReminderPlaceholder } from './core/types';

const PLACEHOLDER_TASK: ReminderPlaceholder = {
  id: 'phase-0-bootstrap',
  title: 'Roast Reminder — Phase 0 Bootstrap',
  snoozeCount: 0,
  toneMode: 'calm',
};

export function App() {
  return (
    <main
      style={{
        minHeight: '100dvh',
        display: 'grid',
        placeItems: 'center',
        backgroundColor: '#000000',
        color: '#f5f5f5',
        fontFamily: 'system-ui, -apple-system, sans-serif',
      }}
    >
      <div style={{ textAlign: 'center', padding: '1.5rem' }}>
        <h1 style={{ margin: '0 0 0.5rem', fontSize: '1.25rem', fontWeight: 500 }}>
          {PLACEHOLDER_TASK.title}
        </h1>
        <p style={{ margin: 0, opacity: 0.65, fontSize: '0.875rem' }}>
          Frontend scaffold ready.
        </p>
      </div>
    </main>
  );
}

export default App;
