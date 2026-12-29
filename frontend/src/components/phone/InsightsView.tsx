import { useEffect, useMemo, useState } from 'react';

import {
  buildInsightsViewModel,
  type ActivityBadgeKind,
  type InsightsFilter,
} from '../../core/insightsModel';
import { useRoastStore } from '../../core/store';

interface InsightsViewProps {
  active: boolean;
}

const FILTER_OPTIONS: readonly [InsightsFilter, string][] = [
  ['all', 'All'],
  ['voice', 'Voice'],
  ['done', 'Done'],
  ['dodged', 'Dodged'],
];

function ActivityBadge({ badge, label }: { badge: ActivityBadgeKind; label: string }) {
  return (
    <div className={`ins-out ${badge}`}>
      {badge === 'done' ? (
        <svg
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M5 12.5l4.5 4.5L19 7.5" />
        </svg>
      ) : null}
      {badge === 'moved' ? (
        <svg
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M21 12a9 9 0 1 1-2.64-6.36" />
          <path d="M21 3v6h-6" />
        </svg>
      ) : null}
      {badge === 'dodged' ? <i className="dot" aria-hidden="true" /> : null}
      <span>{label}</span>
    </div>
  );
}

export function InsightsView({ active }: InsightsViewProps) {
  const insights = useRoastStore((s) => s.insights);
  const tasks = useRoastStore((s) => s.tasks);
  const voicePackId = useRoastStore((s) => s.voiceSettings.packId);
  const loadInsights = useRoastStore((s) => s.loadInsights);

  const [filter, setFilter] = useState<InsightsFilter>('all');
  const [clockTick, setClockTick] = useState<number>(() => Date.now());

  useEffect(() => {
    if (active) {
      setClockTick(Date.now());
      void loadInsights();
    }
  }, [active, loadInsights]);

  const vm = useMemo(() => {
    const tzOffsetMinutes = -new Date(clockTick).getTimezoneOffset();
    return buildInsightsViewModel({
      insights,
      tasks,
      voicePackId,
      nowMs: clockTick,
      tzOffsetMinutes,
      filter,
    });
  }, [clockTick, filter, insights, tasks, voicePackId]);

  const { pulse, hero } = vm;

  return (
    <section
      className={`view${active ? '' : ' right'}`}
      aria-label="Insights"
      aria-hidden={!active}
    >
      <div className="scroll ins-scroll">
        <div className="lab">{vm.headerEyebrow}</div>
        <div className="ins-hd">
          <h2 className="ins-h">Insights</h2>
          <span className="lab ins-count">{vm.loggedCountLabel}</span>
        </div>

        {/* 3-Stat Pulse Strip (Phantom Surface) */}
        <div className="ins-read" role="group" aria-label="Session pulse">
          <div className="ins-pulse-cell">
            <span className="k">Done</span>
            <span className="ins-num ins-num-done">{pulse.doneCount}</span>
          </div>
          <div className="ins-pulse-cell">
            <span className="k">First-Try</span>
            <span
              className={`ins-num ${
                pulse.firstTryTone === 'mint' ? 'ins-num-mint' : 'ins-num-muted'
              }`}
            >
              {pulse.firstTryCount}
            </span>
          </div>
          <div className="ins-pulse-cell">
            <span className="k">Dodged</span>
            <span
              className={`ins-num ${
                pulse.dodgedTone === 'coral' ? 'ins-num-coral' : 'ins-num-muted'
              }`}
            >
              {pulse.dodgedCount}
            </span>
          </div>
        </div>

        {/* Receipt Book Hero Card (Phantom Surface — Warm Sand in GENTLE mode) */}
        <section
          className={`ins-hero${hero.isGentleMode ? ' gentle' : ''}`}
          aria-label={hero.eyebrow}
        >
          <div className="ins-hh">
            <span className={`lab${hero.isGentleMode ? ' ins-lab-sand' : ''}`}>
              {hero.eyebrow}
            </span>
          </div>

          <p className="ins-take">
            {hero.takeawayLead}
            <em>{hero.takeawayTail}</em>
          </p>

          <div className="ins-voice-bar" aria-label="Voice replies breakdown">
            <div className="ins-voice-head">
              <span className="ins-sublab">Voice replies</span>
            </div>
            <div className="ins-voice-grid">
              <div className="ins-voice-cell">
                <span className="ins-voice-k">Done</span>
                <span className="ins-voice-v">{hero.voiceReplies.done}</span>
              </div>
              <div className="ins-voice-cell">
                <span className="ins-voice-k">Moved</span>
                <span
                  className={`ins-voice-v${
                    hero.voiceReplies.moved > 0 ? ' is-mint' : ''
                  }`}
                >
                  {hero.voiceReplies.moved}
                </span>
              </div>
              <div className="ins-voice-cell">
                <span className="ins-voice-k">Excused</span>
                <span className="ins-voice-v">{hero.voiceReplies.excused}</span>
              </div>
            </div>
          </div>

          {!hero.isGentleMode && hero.topExcuse ? (
            <div className="ins-meta-row">
              <span className="ins-meta-k">Repeat excuse</span>
              <span className="ins-meta-v">{hero.topExcuse}</span>
            </div>
          ) : null}

          {!hero.isGentleMode && hero.mostDodgedTask ? (
            <div className="ins-meta-row">
              <span className="ins-meta-k">Most dodged</span>
              <span className="ins-meta-v ins-meta-dodged">
                <span className="ins-meta-title">{hero.mostDodgedTask.title}</span>
                <span className="ins-meta-count">
                  {hero.mostDodgedTask.snoozeCount}&times;
                </span>
              </span>
            </div>
          ) : null}
        </section>

        {/* Activity Feed Header & Filter Chips */}
        <div className="ins-sech">
          <span className="lab">Activity</span>
          <div className="ins-flt" role="group" aria-label="Filter insights activity">
            {FILTER_OPTIONS.map(([key, label]) => (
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

        <div className="ins-feed">
          {vm.filteredRows.length > 0 ? (
            vm.filteredRows.map((row) => (
              <div key={row.id} className="ins-tr">
                <div className="l">
                  <b>{row.title}</b>
                  <span>{row.detail}</span>
                </div>
                <ActivityBadge badge={row.badge} label={row.badgeLabel} />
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
