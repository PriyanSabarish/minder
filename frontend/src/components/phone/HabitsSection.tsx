import { useRoastStore } from '../../core/store';

export function HabitsSection() {
  const habits = useRoastStore((s) => s.habits);
  const incrementHabit = useRoastStore((s) => s.incrementHabit);
  const setActiveView = useRoastStore((s) => s.setActiveView);
  const setToast = useRoastStore((s) => s.setToast);

  return (
    <>
      <section className="habits" aria-label="Habits">
        <div className="lab" style={{ marginLeft: 4 }}>
          Habits
        </div>
        <div className="htiles">
          {habits.map((habit) => {
            const isFull = habit.count >= habit.target;
            return (
              <div key={habit.id} className="htile">
                <b>{habit.title}</b>
                <div className="r">
                  <span className="doto">
                    {habit.count}
                    <span className="hden">/{habit.target}</span>
                  </span>
                  <button
                    type="button"
                    className="hplus"
                    disabled={isFull}
                    aria-label={`Increment ${habit.title}`}
                    onClick={() => {
                      incrementHabit(habit.id);
                      setToast(`${habit.title} logged.`);
                    }}
                  >
                    <svg
                      width="14"
                      height="14"
                      viewBox="0 0 12 12"
                      stroke="#F2F2F2"
                      strokeWidth="1.6"
                      strokeLinecap="round"
                      aria-hidden="true"
                    >
                      <path d="M6 1v10M1 6h10" />
                    </svg>
                  </button>
                </div>
                <div className="hticks" aria-hidden="true">
                  {Array.from({ length: habit.target }, (_, idx) => (
                    <i key={idx} className={idx < habit.count ? 'on' : ''} />
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      <button
        type="button"
        className="seeall"
        onClick={() => setActiveView('all')}
      >
        <span>See all reminders</span>
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="#8C8C8C"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M5 12h14M13 6l6 6-6 6" />
        </svg>
      </button>
    </>
  );
}
