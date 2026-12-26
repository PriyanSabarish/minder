import { useEffect, useMemo, useState } from 'react';

import { useRoastStore } from '../../core/store';
import type { ExcuseBucket, OutcomeRecord } from '../../core/types';

type InsightsFilter = 'all' | 'done' | 'dodge';
type RowOutcomeVisual = 'done' | 'start' | 'dodge' | 'pause';

interface InsightsViewProps {
  active: boolean;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function classifyOutcomeRow(ev: OutcomeRecord): RowOutcomeVisual {
  if (ev.event_type === 'done') {
    return 'done';
  }
  if (ev.event_type === 'step_done' || ev.event_type === 'reschedule') {
    return 'start';
  }
  if (
    ev.event_type === 'pause' ||
    ev.event_type === 'gentle_pivot' ||
    ev.gentle_mode ||
    ev.excuse_bucket === 'not_okay'
  ) {
    return 'pause';
  }
  return 'dodge';
}

function formatOutcomeDetail(ev: OutcomeRecord): string {
  const bucketLabels: Record<ExcuseBucket, string> = {
    too_much: 'Too much',
    busy: 'Busy',
    later: 'Later',
    not_okay: 'Not okay',
  };

  if (ev.event_type === 'done') {
    return 'Completed';
  }
  if (ev.event_type === 'step_done') {
    return 'Too much · Did smallest step';
  }
  if (ev.event_type === 'gentle_pivot') {
    return 'Not okay · Gentle mode';
  }
  if (ev.event_type === 'pause') {
    return 'Not okay · Paused tonight';
  }
  if (ev.event_type === 'reschedule') {
    const prefix = ev.excuse_bucket ? `${bucketLabels[ev.excuse_bucket]} · ` : '';
    const action = ev.action_taken?.replace(/_/g, ' ') ?? 'Rescheduled';
    return `${prefix}${action}`;
  }
  if (ev.event_type === 'snooze') {
    const countMatch = ev.action_taken?.match(/(\d+)/);
    return countMatch ? `Snoozed (${countMatch[1]}×)` : 'Snoozed';
  }
  const bucket = ev.excuse_bucket ? bucketLabels[ev.excuse_bucket] : 'Reply';
  return ev.excuse_text ? `${bucket} · ${ev.excuse_text}` : bucket;
}

const OUTCOME_LABELS: Record<RowOutcomeVisual, string> = {
  done: 'Done',
  start: 'Started',
  dodge: 'Dodged',
  pause: 'Paused',
};

export function InsightsView({ active }: InsightsViewProps) {
  const insights = useRoastStore((s) => s.insights);
  const tasks = useRoastStore((s) => s.tasks);
  const loadInsights = useRoastStore((s) => s.loadInsights);

  const [filter, setFilter] = useState<InsightsFilter>('all');

  useEffect(() => {
    if (active) {
      void loadInsights();
    }
  }, [active, loadInsights]);

  const taskTitleMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const t of tasks) {
      map.set(t.id, t.title);
    }
    return map;
  }, [tasks]);

  const bucketMap = useMemo(() => {
    const map = new Map<ExcuseBucket, { acted: number; total: number; rate: number }>();
    for (const row of insights?.bucket_conversions ?? []) {
      map.set(row.bucket, {
        acted: row.acted_within_24h,
        total: row.total_replies,
        rate: row.conversion_rate,
      });
    }
    return map;
  }, [insights]);

  const ratioFor = (bucket: ExcuseBucket): string => {
    const entry = bucketMap.get(bucket);
    if (!entry) {
      return '0/0';
    }
    return `${entry.acted}/${entry.total}`;
  };

  const takeaway = useMemo(() => {
    const candidates: Array<{ bucket: ExcuseBucket; lead: string; tail: string }> = [
      { bucket: 'too_much', lead: 'Splitting tasks', tail: ' gets you moving.' },
      { bucket: 'busy', lead: 'Rescheduling cleanly', tail: ' gets it done.' },
      { bucket: 'later', lead: '1-hour roast loops', tail: ' pull you back.' },
    ];
    let best = candidates[0];
    let bestScore = -1;
    for (const c of candidates) {
      const stats = bucketMap.get(c.bucket);
      if (stats && stats.total > 0 && stats.rate > bestScore) {
        best = c;
        bestScore = stats.rate;
      }
    }
    if (bestScore < 0) {
      return { lead: 'Splitting tasks', tail: ' gets you moving.' };
    }
    return best;
  }, [bucketMap]);

  const rows = useMemo(() => {
    const events = insights?.recent_events ?? [];
    return events
      .map((ev) => ({
        id: ev.id,
        title: taskTitleMap.get(ev.task_id) ?? 'Reminder',
        detail: formatOutcomeDetail(ev),
        visual: classifyOutcomeRow(ev),
      }))
      .filter((row) => {
        if (filter === 'all') return true;
        if (filter === 'done') return row.visual === 'done' || row.visual === 'start';
        return row.visual === 'dodge';
      });
  }, [filter, insights, taskTitleMap]);

  const totalTasks = insights?.total_tasks ?? tasks.length;
  const totalSnoozes = insights?.total_snoozes ?? 0;
  const totalAnswered = insights?.total_answered ?? 0;
  const actionRatePct = Math.round((insights?.action_rate_24h ?? 0) * 100);

  return (
    <section
      className={`view${active ? '' : ' right'}`}
      aria-label="Insights"
      aria-hidden={!active}
    >
      <div className="scroll">
        <div className="lab">Live Session &middot; This Week</div>
        <div className="ins-hd">
          <h2 className="ins-h">Insights</h2>
          <span className="lab">{insights?.recent_events.length ?? 0} logged</span>
        </div>

        <div className="ins-read">
          <div>
            <span className="k">Reminders</span>
            <span className="doto">{pad2(totalTasks)}</span>
          </div>
          <div>
            <span className="k">Snoozes</span>
            <span className="doto">{pad2(totalSnoozes)}</span>
          </div>
          <div>
            <span className="k">Answered</span>
            <span className="doto">{pad2(totalAnswered)}</span>
          </div>
        </div>

        <section className="ins-hero">
          <div className="ins-hh">
            <span className="lab">What works on you</span>
            <div className="ins-stat">
              <span className="doto">{actionRatePct}%</span>
              <span className="s">Acted in 24h</span>
            </div>
          </div>

          <p className="ins-take">
            {takeaway.lead}
            <em>{takeaway.tail}</em>
          </p>

          <div className="ins-rank">
            <div className="l">
              Too much
              <span>&rarr; Split into smallest step</span>
            </div>
            <span className="doto" style={{ fontSize: 20 }}>
              {ratioFor('too_much')}
            </span>
          </div>

          <div className="ins-rank">
            <div className="l">
              Busy
              <span>&rarr; Rescheduled cleanly</span>
            </div>
            <span className="doto" style={{ fontSize: 20 }}>
              {ratioFor('busy')}
            </span>
          </div>

          <div className="ins-rank">
            <div className="l">
              Later
              <span>&rarr; 1 hour roast loop</span>
            </div>
            <span className="doto" style={{ fontSize: 20 }}>
              {ratioFor('later')}
            </span>
          </div>
        </section>

        <div className="ins-sech">
          <span className="lab">Dodged &amp; answered</span>
          <div className="ins-flt" role="group" aria-label="Filter insights log">
            {(
              [
                ['all', 'All'],
                ['done', 'Done'],
                ['dodge', 'Dodged'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                aria-pressed={filter === key}
                onClick={() => setFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div style={{ marginTop: 6 }}>
          {rows.length > 0 ? (
            rows.map((row) => (
              <div key={row.id} className="ins-tr">
                <div className="l">
                  <b>{row.title}</b>
                  <span>{row.detail}</span>
                </div>
                <div className={`ins-out ${row.visual}`}>
                  {row.visual === 'done' ? (
                    <svg
                      width="13"
                      height="13"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="#F2F2F2"
                      strokeWidth="2.4"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      <path d="M5 12.5l4.5 4.5L19 7.5" />
                    </svg>
                  ) : null}
                  {row.visual === 'start' ? (
                    <svg width="13" height="13" viewBox="0 0 24 24" aria-hidden="true">
                      <circle
                        cx="12"
                        cy="12"
                        r="8"
                        fill="none"
                        stroke="#A0A0A0"
                        strokeWidth="2"
                      />
                      <path d="M12 4a8 8 0 0 0 0 16z" fill="#A0A0A0" />
                    </svg>
                  ) : null}
                  {row.visual === 'dodge' ? <i className="dot" aria-hidden="true" /> : null}
                  <span>{OUTCOME_LABELS[row.visual]}</span>
                </div>
              </div>
            ))
          ) : (
            <div className="empty">No logged activity for this filter yet.</div>
          )}
        </div>
      </div>
    </section>
  );
}
