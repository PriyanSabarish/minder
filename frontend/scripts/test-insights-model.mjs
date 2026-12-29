/**
 * Pure TypeScript unit tests for frontend/src/core/insightsModel.ts.
 * Verifies:
 *   1. Consecutive plain snooze collapsing ("Snoozed 5×") using latest timestamp in run
 *   2. Voice-excuse rows remain separate from plain-snooze runs (voice notes never swallowed)
 *      and paired voice_excuse_logged + voice_excuse_snooze_* coalesce into one voice row
 *   3. ISO-to-local reschedule formatting ("Moved to 6:03 PM" / "Moved to Tomorrow 6:03 PM")
 *   4. Tamil Unicode ([\u0B80-\u0BFF]) scrubbing & repeated ellipsis collapse (... ... -> ...)
 *      plus "Past reminder" fallback (zero "Reminder" fallback)
 *   5. All / Voice / Done / Dodged filtering
 *   6. Scoped GENTLE hero override (gentle_only pack, active gentle card, <24h gentle log,
 *      and non-locking >24h historical gentle rows) + cohort-safe pulse stats
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const coreDir = path.resolve(__dirname, '../src/core');

function loadTsModule(filename, injectedModules = {}) {
  const fullPath = path.join(coreDir, filename);
  const source = fs.readFileSync(fullPath, 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;

  const mod = { exports: {} };
  const customRequire = (spec) => {
    if (injectedModules[spec]) {
      return injectedModules[spec];
    }
    throw new Error(`Unexpected require('${spec}') in pure core test`);
  };
  const fn = new Function('exports', 'module', 'require', transpiled);
  fn(mod.exports, mod, customRequire);
  return mod.exports;
}

const types = loadTsModule('types.ts');
const ordering = loadTsModule('ordering.ts');
const timeMapping = loadTsModule('timeMapping.ts', { './ordering': ordering });
const insightsModel = loadTsModule('insightsModel.ts', {
  './ordering': ordering,
  './timeMapping': timeMapping,
  './types': types,
});

const {
  buildActivityRows,
  buildInsightsViewModel,
  extractRescheduleIso,
  filterActivityRows,
  formatRescheduledLocalLabel,
  scrubInsightsText,
} = insightsModel;

const TAMIL_RE = /[\u0B80-\u0BFF]/;
// Anchor: 2026-12-29 14:00:00 +11:00 (AEDT, tzOffsetMinutes = +660)
const TZ_AEDT = 660;
const NOW_MS = Date.parse('2026-12-29T14:00:00+11:00');

// 1. Tamil scrubbing & ellipsis collapsing
assert.equal(scrubInsightsText('முடியாது.'), null);
assert.equal(scrubInsightsText('... ...'), null);
assert.equal(
  scrubInsightsText('Traffic... ... super slow இப்போ'),
  'Traffic... super slow',
);

// 2. ISO-to-local reschedule formatting
assert.equal(
  formatRescheduledLocalLabel('2026-12-29T18:03:43+11:00', NOW_MS, TZ_AEDT),
  'Moved to 6:03 PM',
);
assert.equal(
  formatRescheduledLocalLabel('2026-12-30T18:03:43+11:00', NOW_MS, TZ_AEDT),
  'Moved to Tomorrow 6:03 PM',
);
assert.equal(
  formatRescheduledLocalLabel('2026-12-31T09:15:00+11:00', NOW_MS, TZ_AEDT),
  'Moved to Thu 31 Dec · 9:15 AM',
);
assert.equal(
  extractRescheduleIso({
    id: 'r1',
    task_id: 't1',
    event_type: 'reschedule',
    action_taken: 'voice_reschedule_2026-12-30T18:03:43+11:00',
    gentle_mode: false,
    created_at: '2026-12-29T13:50:00+11:00',
  }),
  '2026-12-30T18:03:43+11:00',
);

// 3. Consecutive plain snooze collapsing (latest timestamp preserved) + separate voice excuse row
const events = [
  // 2 plain snoozes for t1 (intentionally out-of-order timestamps inside run to verify max picked)
  {
    id: 'snz_older',
    task_id: 't1',
    task_title: 'Bring parcel inside',
    event_type: 'snooze',
    action_taken: 'snooze_4',
    gentle_mode: false,
    created_at: '2026-12-29T13:40:00+11:00',
  },
  {
    id: 'snz_latest',
    task_id: 't1',
    task_title: 'Bring parcel inside',
    event_type: 'snooze',
    action_taken: 'snooze_5',
    gentle_mode: false,
    created_at: '2026-12-29T13:45:00+11:00',
  },
  // Paired voice excuse + companion snooze for same task t1 (must stay separate from plain snoozes!)
  {
    id: 'v_exc',
    task_id: 't1',
    task_title: 'Bring parcel inside',
    event_type: 'excuse_reply',
    excuse_text: 'Stuck in traffic... ... almost there',
    excuse_bucket: 'later',
    action_taken: 'voice_excuse_logged',
    gentle_mode: false,
    created_at: '2026-12-29T13:30:02+11:00',
  },
  {
    id: 'v_exc_snz',
    task_id: 't1',
    task_title: 'Bring parcel inside',
    event_type: 'snooze',
    excuse_text: 'Stuck in traffic... ... almost there',
    excuse_bucket: 'later',
    action_taken: 'voice_excuse_snooze_3',
    gentle_mode: false,
    created_at: '2026-12-29T13:30:00+11:00',
  },
  // 3 more plain snoozes for t1 right after the voice excuse -> separate Snoozed 3× run
  {
    id: 'snz_b1',
    task_id: 't1',
    task_title: 'Bring parcel inside',
    event_type: 'snooze',
    action_taken: 'snooze_2',
    gentle_mode: false,
    created_at: '2026-12-29T13:20:00+11:00',
  },
  {
    id: 'snz_b2',
    task_id: 't1',
    task_title: 'Bring parcel inside',
    event_type: 'snooze',
    action_taken: 'snooze_1',
    gentle_mode: false,
    created_at: '2026-12-29T13:15:00+11:00',
  },
  {
    id: 'snz_b3',
    task_id: 't1',
    task_title: 'Bring parcel inside',
    event_type: 'snooze',
    action_taken: 'silent_snooze_15m',
    gentle_mode: false,
    created_at: '2026-12-29T13:10:00+11:00',
  },
  // Voice reschedule with raw ISO in action_taken
  {
    id: 'v_resched',
    task_id: 't2',
    task_title: 'Reply to landlord',
    event_type: 'reschedule',
    excuse_bucket: 'busy',
    action_taken: 'voice_reschedule_2026-12-30T18:03:43+11:00',
    gentle_mode: false,
    created_at: '2026-12-29T13:05:00+11:00',
  },
  // Voice done with Tamil-only task_title -> falls back to "Past reminder" (never "Reminder")
  {
    id: 'v_done',
    task_id: 'orphan_99',
    task_title: 'முடியாது.',
    event_type: 'done',
    action_taken: 'voice_reply_done',
    gentle_mode: false,
    created_at: '2026-12-29T12:50:00+11:00',
  },
  // Historical gentle event (> 24h ago) with raw Tamil transcript -> scrubbed to clean pause note
  {
    id: 'old_gentle',
    task_id: 't3',
    task_title: 'Submit lab report',
    event_type: 'gentle_pivot',
    excuse_text: 'முடியாது.',
    excuse_bucket: 'not_okay',
    action_taken: 'voice_gentle_mode',
    gentle_mode: true,
    created_at: '2026-12-27T10:00:00+11:00',
  },
];

const rows = buildActivityRows(events, new Map(), NOW_MS, TZ_AEDT);
assert.equal(rows.length, 6, `Expected 6 collapsed rows, got ${rows.length}`);

// First collapsed run (2 plain snoozes -> latest timestamp snz_latest)
assert.equal(rows[0].id, 'snz_latest');
assert.equal(rows[0].detail, 'Snoozed 2×');
assert.equal(rows[0].createdAt, '2026-12-29T13:45:00+11:00');
assert.equal(rows[0].badge, 'dodged');
assert.equal(rows[0].isVoice, false);

// Voice excuse row preserved separately (companion voice_excuse_snooze coalesced)
assert.equal(rows[1].id, 'v_exc');
assert.equal(rows[1].detail, 'Stuck in traffic... almost there');
assert.equal(rows[1].badge, 'dodged');
assert.equal(rows[1].isVoice, true);

// Second plain snooze run (3 plain snoozes -> Snoozed 3×)
assert.equal(rows[2].detail, 'Snoozed 3×');
assert.equal(rows[2].createdAt, '2026-12-29T13:20:00+11:00');
assert.equal(rows[2].isVoice, false);

// Reschedule formatted in local human time (no raw ISO leak)
assert.equal(rows[3].detail, 'Moved to Tomorrow 6:03 PM');
assert.equal(rows[3].badge, 'moved');
assert.equal(rows[3].isVoice, true);
assert.ok(!rows[3].detail.includes('2026-12-30T'));

// Done row falls back to "Past reminder" (zero "Reminder" fallback, zero Tamil)
assert.equal(rows[4].title, 'Past reminder');
assert.equal(rows[4].detail, 'Completed by voice');
assert.equal(rows[4].badge, 'done');
assert.equal(rows[4].isVoice, true);

// Historical gentle row keeps warm sand badge & clean note
assert.equal(rows[5].detail, 'Gentle pause · Roasts paused');
assert.equal(rows[5].badge, 'gentle');
assert.equal(rows[5].badgeLabel, 'Gentle');

for (const row of rows) {
  assert.ok(!TAMIL_RE.test(row.title), `Tamil in title: ${row.title}`);
  assert.ok(!TAMIL_RE.test(row.detail), `Tamil in detail: ${row.detail}`);
  assert.ok(!row.detail.includes('... ...'));
  assert.notEqual(row.title, 'Reminder');
}

// 4. Filter chips: All / Voice / Done / Dodged
assert.equal(filterActivityRows(rows, 'all').length, 6);
assert.equal(filterActivityRows(rows, 'voice').length, 4); // v_exc, v_resched, v_done, old_gentle
assert.equal(filterActivityRows(rows, 'done').length, 1);
assert.equal(filterActivityRows(rows, 'dodged').length, 3); // 2 snooze runs + 1 voice excuse

// 5. Full ViewModel: normal mode with >24h old gentle row does NOT lock Hero into GENTLE mode
const baseInsights = {
  total_tasks: 4,
  open_tasks: 2,
  done_tasks: 2,
  dodged_tasks: 1,
  total_snoozes: 5,
  total_answered: 2,
  action_rate_24h: 0.5,
  bucket_conversions: [],
  recent_events: events,
  done_count: 2,
  first_try_count: 1,
  snooze_count: 5,
  voice_replies: { done: 1, rescheduled: 1, excused: 1, gentle: 1 },
  top_excuse: 'Stuck in traffic... ... இப்போ',
  most_dodged_task: { title: 'Bring parcel inside', snooze_count: 4 },
  gentle_active: false,
};

const normalVm = buildInsightsViewModel({
  insights: baseInsights,
  tasks: [],
  voicePackId: 'deadpan_en',
  nowMs: NOW_MS,
  tzOffsetMinutes: TZ_AEDT,
  filter: 'all',
});

assert.equal(normalVm.isGentleMode, false);
assert.equal(normalVm.hero.isGentleMode, false);
assert.equal(normalVm.pulse.doneCount, 2);
assert.equal(normalVm.pulse.firstTryCount, 1);
assert.equal(normalVm.pulse.dodgedCount, 5);
assert.equal(normalVm.pulse.firstTryTone, 'mint');
assert.equal(normalVm.pulse.dodgedTone, 'coral');
assert.equal(normalVm.hero.topExcuse, 'Stuck in traffic...');
assert.equal(normalVm.hero.mostDodgedTask?.title, 'Bring parcel inside');
assert.equal(normalVm.hero.mostDodgedTask?.snoozeCount, 4);
assert.ok(!TAMIL_RE.test(JSON.stringify(normalVm)));

// 6. GENTLE Hero override via voicePackId === 'gentle_only'
const gentlePackVm = buildInsightsViewModel({
  insights: baseInsights,
  tasks: [],
  voicePackId: 'gentle_only',
  nowMs: NOW_MS,
  tzOffsetMinutes: TZ_AEDT,
  filter: 'all',
});
assert.equal(gentlePackVm.isGentleMode, true);
assert.equal(gentlePackVm.hero.isGentleMode, true);
assert.equal(gentlePackVm.pulse.dodgedTone, 'muted');
assert.equal(gentlePackVm.hero.topExcuse, null);
assert.equal(gentlePackVm.hero.mostDodgedTask, null);
assert.match(gentlePackVm.hero.takeawayLead, /paused/i);

// 7. GENTLE Hero override via active gentle task OR gentle_active=true
const gentleActiveVm = buildInsightsViewModel({
  insights: { ...baseInsights, gentle_active: true },
  tasks: [],
  voicePackId: 'tanglish_banter',
  nowMs: NOW_MS,
  tzOffsetMinutes: TZ_AEDT,
  filter: 'all',
});
assert.equal(gentleActiveVm.isGentleMode, true);
assert.equal(gentleActiveVm.hero.topExcuse, null);
assert.equal(gentleActiveVm.hero.mostDodgedTask, null);
assert.equal(gentleActiveVm.pulse.dodgedTone, 'muted');

// 8. Cohort safety: firstTryCount never exceeds doneCount
const cohortVm = buildInsightsViewModel({
  insights: { ...baseInsights, done_count: 1, first_try_count: 5 },
  tasks: [],
  voicePackId: 'deadpan_en',
  nowMs: NOW_MS,
  tzOffsetMinutes: TZ_AEDT,
  filter: 'all',
});
assert.equal(cohortVm.pulse.doneCount, 1);
assert.equal(cohortVm.pulse.firstTryCount, 1);

console.log('✓ insightsModel pure core tests passed (8/8 assertions groups)');
