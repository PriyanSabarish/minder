/**
 * Pure TypeScript unit tests for frontend/src/core/timeMapping.ts and ordering.ts.
 * Verifies:
 *   1. buildLocalIso across AM/PM boundaries (12:00 AM -> 00:00, 12:00 PM -> 12:00, 11:59 PM -> 23:59)
 *   2. Locked east-of-UTC offset sign convention across +11:00 (AEDT), +05:30 (IST), and -05:00 (EST)
 *   3. formatDueLabel for overdue, imminent, today, tomorrow, future date, and no-time tasks
 *   4. computeFirstNudgeTime midnight wrap-around (12:15 AM - 60m -> previous day 11:15 pm)
 *   5. computeDefaultPickerTime midnight rollover (+15m next 5-min mark)
 *   6. Live ordering.ts transition into Tier 0 when nowMs passes due_at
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

const ordering = loadTsModule('ordering.ts');
const timeMapping = loadTsModule('timeMapping.ts', { './ordering': ordering });
const voicePacks = loadTsModule('voicePacks.ts', { './timeMapping': timeMapping });
const types = loadTsModule('types.ts');
const tagLinter = loadTsModule('tagLinter.ts', { './types': types });

const {
  buildLocalIso,
  computeDefaultPickerTime,
  computeFirstNudgeTime,
  computeHoursUntilDue,
  formatClock24,
  formatDueLabel,
  formatHeaderDate,
  formatLateLabel,
  formatTimezoneOffset,
  getTimeOfDayBucket,
  localPartsToUtcMs,
  to24Hour,
  utcMsToLocalParts,
} = timeMapping;

const AEDT = 660; // +11:00
const IST = 330;  // +05:30
const EST = -300; // -05:00

// 1. AM/PM boundary tests for buildLocalIso & to24Hour
assert.equal(to24Hour(12, 'AM'), 0);
assert.equal(to24Hour(12, 'PM'), 12);
assert.equal(to24Hour(11, 'PM'), 23);
assert.equal(to24Hour(1, 'AM'), 1);
assert.equal(to24Hour(1, 'PM'), 13);

assert.equal(
  buildLocalIso({ year: 2026, month: 12, day: 29, hour12: 12, minute: 0, period: 'AM' }, AEDT),
  '2026-12-29T00:00:00+11:00',
);
assert.equal(
  buildLocalIso({ year: 2026, month: 12, day: 29, hour12: 12, minute: 0, period: 'PM' }, AEDT),
  '2026-12-29T12:00:00+11:00',
);
assert.equal(
  buildLocalIso({ year: 2026, month: 12, day: 29, hour12: 11, minute: 59, period: 'PM' }, AEDT),
  '2026-12-29T23:59:00+11:00',
);

// 2. Timezone offset sign convention locked across +11:00 (AEDT), +05:30 (IST), and -05:00 (EST)
assert.equal(formatTimezoneOffset(AEDT), '+11:00');
assert.equal(formatTimezoneOffset(IST), '+05:30');
assert.equal(formatTimezoneOffset(EST), '-05:00');
assert.equal(formatTimezoneOffset(0), '+00:00');

for (const [tz, expectedSuffix] of [
  [AEDT, '+11:00'],
  [IST, '+05:30'],
  [EST, '-05:00'],
]) {
  const parts = { year: 2026, month: 12, day: 29, hour12: 8, minute: 35, period: 'PM', second: 0 };
  const iso = buildLocalIso(parts, tz);
  assert.equal(iso, `2026-12-29T20:35:00${expectedSuffix}`);
  const utcMs = localPartsToUtcMs(parts, tz);
  assert.equal(utcMs, Date.parse(iso), `UTC ms mismatch for offset ${expectedSuffix}`);
  const roundTrip = utcMsToLocalParts(utcMs, tz);
  assert.equal(roundTrip.year, 2026);
  assert.equal(roundTrip.month, 12);
  assert.equal(roundTrip.day, 29);
  assert.equal(roundTrip.hour12, 8);
  assert.equal(roundTrip.minute, 35);
  assert.equal(roundTrip.period, 'PM');
}

// Verify same UTC instant renders correctly across all 3 zones:
// 2026-12-28T18:30:00Z => AEDT 2026-12-29 05:30, IST 2026-12-29 00:00, EST 2026-12-28 13:30
const instantMs = Date.parse('2026-12-28T18:30:00Z');
assert.equal(formatClock24(instantMs, AEDT), '05:30');
assert.equal(formatHeaderDate(instantMs, AEDT), 'Tue 29 Dec');
assert.equal(getTimeOfDayBucket(instantMs, AEDT), 'morning');

assert.equal(formatClock24(instantMs, IST), '00:00');
assert.equal(formatHeaderDate(instantMs, IST), 'Tue 29 Dec');
assert.equal(getTimeOfDayBucket(instantMs, IST), 'late_night');

assert.equal(formatClock24(instantMs, EST), '13:30');
assert.equal(formatHeaderDate(instantMs, EST), 'Mon 28 Dec');
assert.equal(getTimeOfDayBucket(instantMs, EST), 'afternoon');

// 3. formatDueLabel across overdue, imminent, today, tomorrow, future date, and no-time
const nowAedtMs = Date.parse('2026-12-29T19:45:00+11:00');

assert.deepEqual(
  {
    label: formatDueLabel(null, nowAedtMs, AEDT).label,
    isOverdue: formatDueLabel(null, nowAedtMs, AEDT).isOverdue,
  },
  { label: 'No time', isOverdue: false },
);

const overdue12m = formatDueLabel('2026-12-29T19:33:00+11:00', nowAedtMs, AEDT);
assert.equal(overdue12m.isOverdue, true);
assert.equal(overdue12m.label, '12m overdue');

const overdue2h = formatDueLabel('2026-12-29T17:30:00+11:00', nowAedtMs, AEDT);
assert.equal(overdue2h.isOverdue, true);
assert.equal(overdue2h.label, '2h overdue');

const overdueYesterday = formatDueLabel('2026-12-28T20:00:00+11:00', nowAedtMs, AEDT);
assert.equal(overdueYesterday.isOverdue, true);
assert.equal(overdueYesterday.label, 'Yesterday 8:00 pm');

const overdue3d = formatDueLabel('2026-12-26T10:00:00+11:00', nowAedtMs, AEDT);
assert.equal(overdue3d.isOverdue, true);
assert.equal(overdue3d.label, '3d overdue');

const imminent = formatDueLabel('2026-12-29T20:03:00+11:00', nowAedtMs, AEDT);
assert.equal(imminent.isOverdue, false);
assert.equal(imminent.isImminent, true);
assert.equal(imminent.label, 'In 18m · 8:03 pm');
assert.equal(
  formatDueLabel('2026-12-29T20:03:00+11:00', nowAedtMs, AEDT, { compact: true }).label,
  '8:03 pm',
);

const laterToday = formatDueLabel('2026-12-29T22:15:00+11:00', nowAedtMs, AEDT);
assert.equal(laterToday.isOverdue, false);
assert.equal(laterToday.label, '10:15 pm');

const tomorrow = formatDueLabel('2026-12-30T09:00:00+11:00', nowAedtMs, AEDT);
assert.equal(tomorrow.isOverdue, false);
assert.equal(tomorrow.label, 'Tomorrow 9:00 am');

const futureDate = formatDueLabel('2027-01-02T17:00:00+11:00', nowAedtMs, AEDT);
assert.equal(futureDate.isOverdue, false);
assert.equal(futureDate.label, 'Sat 2 Jan · 5:00 pm');

assert.equal(computeHoursUntilDue('2026-12-29T21:45:00+11:00', nowAedtMs), 2);

// 4. First-nudge midnight wrap-around across all 3 timezones
for (const [tz, expectedSuffix] of [
  [AEDT, '+11:00'],
  [IST, '+05:30'],
  [EST, '-05:00'],
]) {
  const target = { year: 2026, month: 12, day: 29, hour12: 12, minute: 15, period: 'AM' };
  const nudge1h = computeFirstNudgeTime(target, 60, tz);
  assert.equal(nudge1h.wrappedPrevDay, true);
  assert.equal(nudge1h.year, 2026);
  assert.equal(nudge1h.month, 12);
  assert.equal(nudge1h.day, 28);
  assert.equal(nudge1h.hour12, 11);
  assert.equal(nudge1h.minute, 15);
  assert.equal(nudge1h.period, 'PM');
  assert.equal(nudge1h.clockLabel, '11:15 pm');
  assert.equal(nudge1h.iso, `2026-12-28T23:15:00${expectedSuffix}`);

  const nudge15m = computeFirstNudgeTime(target, 15, tz);
  assert.equal(nudge15m.wrappedPrevDay, false);
  assert.equal(nudge15m.iso, `2026-12-29T00:00:00${expectedSuffix}`);
}

// 5. Default picker time (+15m snapped to next 5-min mark) + midnight rollover
const lateMs = Date.parse('2026-12-28T23:48:00+11:00');
const defMidnight = computeDefaultPickerTime(lateMs, AEDT);
assert.equal(defMidnight.year, 2026);
assert.equal(defMidnight.month, 12);
assert.equal(defMidnight.day, 29);
assert.equal(defMidnight.hour12, 12);
assert.equal(defMidnight.minute, 5);
assert.equal(defMidnight.period, 'AM');

// 6. Pure ordering.ts transitions dynamically as nowMs passes due_at
const dynamicTask = {
  id: 'dyn-1',
  title: 'Submit quiz',
  group_name: 'Assignments',
  due_at: '2026-12-29T20:00:00+11:00',
  important: true,
  roast_level: 'medium',
  snooze_count: 0,
  status: 'open',
  gentle_mode: false,
  carousel_state: 'ask',
  smallest_step: null,
  notes: null,
  created_at: '2026-12-29T08:00:00Z',
  updated_at: '2026-12-29T08:00:00Z',
  completed_at: null,
};
assert.equal(
  ordering.classifyTaskTier(dynamicTask, Date.parse('2026-12-29T19:55:00+11:00')),
  1,
);
assert.equal(
  ordering.classifyTaskTier(dynamicTask, Date.parse('2026-12-29T20:05:00+11:00')),
  0,
);

// 7. Initial live seed dataset: exact count = 2 carousel cards + 4 upcoming groups (02 each)
const seedRefDate = new Date('2026-12-29T19:45:00+11:00');
const seedNowMs = seedRefDate.getTime();
const seedCreates = voicePacks.buildDemoSeedTasks(seedRefDate, AEDT);
assert.equal(seedCreates.length, 10);

const seedRecords = seedCreates.map((c, idx) => ({
  id: `seed-${idx + 1}`,
  title: c.title,
  group_name: c.group_name ?? 'Assignments',
  due_at: c.due_at ?? null,
  important: Boolean(c.important),
  roast_level: c.roast_level ?? 'medium',
  snooze_count: c.snooze_count ?? 0,
  status: 'open',
  gentle_mode: false,
  carousel_state: 'ask',
  smallest_step: null,
  notes: c.notes ?? null,
  created_at: '2026-12-29T08:00:00Z',
  updated_at: '2026-12-29T08:00:00Z',
  completed_at: null,
  first_nudge_minutes: c.first_nudge_minutes ?? null,
}));

const initialPartition = ordering.partitionTodayTasks(seedRecords, seedNowMs, 4, null);
assert.equal(initialPartition.carousel.length, 2, 'Initial seed must have exactly 2 carousel cards');
assert.deepEqual(
  initialPartition.carousel.map((t) => t.title),
  ['Bring parcel inside from front door', 'Reply to landlord about lease'],
);
assert.equal(initialPartition.list.length, 8);

const groupedInitial = ordering.groupTasksByCategory(initialPartition.list);
assert.deepEqual(
  groupedInitial.map((g) => [g.groupName, g.tasks.length]),
  [
    ['People & Admin', 2],
    ['Chores', 2],
    ['Assignments', 2],
    ['Personal', 2],
  ],
);

// None of the 8 upcoming tasks should trigger nudge window at boot
for (const upcoming of initialPartition.list) {
  assert.equal(
    ordering.isTaskNudgeWindowReached(upcoming, seedNowMs),
    false,
    `Upcoming task "${upcoming.title}" must not trigger at boot`,
  );
}

// 8. Rescheduling a 4x-snoozed carousel task (+15m or Tomorrow) immediately exits carousel
//    into its upcoming group while retaining snooze_count, and clearing both yields All clear.
const parcelId = initialPartition.carousel[0].id;
const landlordId = initialPartition.carousel[1].id;
const plus15mIso = timeMapping.formatUtcMsAsLocalIso(seedNowMs + 15 * 60_000, AEDT);
const tomorrow9amIso = '2026-12-30T09:00:00+11:00';

const afterRescheduleFirst = seedRecords.map((t) =>
  t.id === parcelId
    ? { ...t, due_at: plus15mIso, snooze_count: 5, carousel_state: 'ask' }
    : t,
);
const partAfterFirst = ordering.partitionTodayTasks(afterRescheduleFirst, seedNowMs, 4, null);
assert.equal(partAfterFirst.carousel.length, 1);
assert.equal(partAfterFirst.carousel[0].id, landlordId);
const movedParcel = partAfterFirst.list.find((t) => t.id === parcelId);
assert.ok(movedParcel, 'Rescheduled 5x-snoozed parcel task must appear in upcoming list');
assert.equal(movedParcel.snooze_count, 5, 'Rescheduled task must retain snooze_count');

// Boomerang guard: snooze_count >= 1 ignores first_nudge_minutes=15 so +15m does NOT re-fire immediately
assert.equal(
  ordering.isTaskNudgeWindowReached(movedParcel, seedNowMs),
  false,
  'Snoozed +15m task with first_nudge_minutes=15 must NOT boomerang immediately',
);
assert.equal(
  ordering.isTaskNudgeWindowReached(movedParcel, seedNowMs + 15 * 60_000),
  true,
  'Snoozed +15m task must fire right at its new due_at',
);
// Re-enters carousel naturally once real clock reaches new due_at
assert.equal(
  ordering.classifyTaskTier(movedParcel, seedNowMs + 15 * 60_000),
  0,
);

// Moving second carousel card to tomorrow clears carousel completely -> All clear
const afterBothMoved = afterRescheduleFirst.map((t) =>
  t.id === landlordId
    ? { ...t, due_at: tomorrow9amIso, carousel_state: 'ask' }
    : t,
);
const partAllClear = ordering.partitionTodayTasks(afterBothMoved, seedNowMs, 4, null);
assert.equal(partAllClear.carousel.length, 0, 'Clearing both cards must produce All clear');
assert.equal(partAllClear.list.length, 10);

// 9. Muting a carousel card immediately exits carousel and preserves it in the list with muted state
const afterMute = seedRecords.map((t) =>
  t.id === parcelId ? { ...t, carousel_state: 'muted' } : t,
);
const partAfterMute = ordering.partitionTodayTasks(afterMute, seedNowMs, 4, parcelId);
assert.equal(partAfterMute.carousel.length, 1);
assert.equal(partAfterMute.carousel[0].id, landlordId);
const mutedInList = partAfterMute.list.find((t) => t.id === parcelId);
assert.ok(mutedInList, 'Muted task must remain visible in list below');
assert.equal(mutedInList.carousel_state, 'muted');

// 10. Newly created snooze_count === 0 task triggers nudge window at due_at - first_nudge_minutes
const freshZeroSnooze = {
  ...dynamicTask,
  id: 'fresh-0',
  due_at: '2026-12-29T20:15:00+11:00',
  snooze_count: 0,
  first_nudge_minutes: 15,
};
assert.equal(
  ordering.isTaskNudgeWindowReached(freshZeroSnooze, Date.parse('2026-12-29T19:59:00+11:00')),
  false,
);
assert.equal(
  ordering.isTaskNudgeWindowReached(freshZeroSnooze, Date.parse('2026-12-29T20:00:00+11:00')),
  true,
);

// 11. Phantom Card formatLateLabel (time-only + imminent countdown) & repeated-ellipsis copy hygiene
assert.deepEqual(
  formatLateLabel('2026-12-29T19:10:00+11:00', nowAedtMs),
  { label: '35m late', isOverdue: true },
);
assert.deepEqual(
  formatLateLabel('2026-12-29T17:30:00+11:00', nowAedtMs),
  { label: '2h late', isOverdue: true },
);
assert.deepEqual(
  formatLateLabel('2026-12-26T10:00:00+11:00', nowAedtMs),
  { label: '3d late', isOverdue: true },
);
// Explicit diffMs === 0, < 1m remaining, AND < 1m past due -> Due now (isOverdue: false, neutral gray)
assert.deepEqual(
  formatLateLabel('2026-12-29T19:45:00+11:00', nowAedtMs),
  { label: 'Due now', isOverdue: false },
);
assert.deepEqual(
  formatLateLabel('2026-12-29T19:45:30+11:00', nowAedtMs),
  { label: 'Due now', isOverdue: false },
);
assert.deepEqual(
  formatLateLabel('2026-12-29T19:44:30+11:00', nowAedtMs),
  { label: 'Due now', isOverdue: false },
);
assert.deepEqual(
  formatLateLabel('2026-12-29T19:44:01+11:00', nowAedtMs),
  { label: 'Due now', isOverdue: false },
);
// Coral overdue flag kicks in strictly at 1m late and older
assert.deepEqual(
  formatLateLabel('2026-12-29T19:44:00+11:00', nowAedtMs),
  { label: '1m late', isOverdue: true },
);
// Imminent countdowns: +8m, +15m, and boundary 59m 30s -> in 1h (never in 60m)
assert.deepEqual(
  formatLateLabel('2026-12-29T19:53:00+11:00', nowAedtMs),
  { label: 'in 8m', isOverdue: false },
);
assert.deepEqual(
  formatLateLabel('2026-12-29T20:00:00+11:00', nowAedtMs),
  { label: 'in 15m', isOverdue: false },
);
assert.deepEqual(
  formatLateLabel('2026-12-29T20:44:30+11:00', nowAedtMs),
  { label: 'in 1h', isOverdue: false },
);
assert.equal(
  tagLinter.stripBulbulTags('<confused>Three snoozes... [LAUGH] ... still waiting.'),
  'Three snoozes... still waiting.',
);
assert.equal(
  tagLinter.collapseRepeatedEllipses('Bring it in... ... already'),
  'Bring it in... already',
);

// 12. Imminent upcoming tasks (<= 15m, snooze_count === 0) surface in Phantom Card carousel
assert.equal(ordering.IMMINENT_CAROUSEL_WINDOW_MS, 15 * 60 * 1000);
const makeTask = (id, overrides) => ({
  id,
  title: `Task ${id}`,
  group_name: 'Personal',
  due_at: null,
  important: false,
  roast_level: 'medium',
  snooze_count: 0,
  status: 'open',
  gentle_mode: false,
  carousel_state: 'ask',
  smallest_step: null,
  notes: null,
  created_at: '2026-12-29T08:00:00Z',
  updated_at: '2026-12-29T08:00:00Z',
  completed_at: null,
  ...overrides,
});

const immNowMs = Date.parse('2026-12-29T19:45:00+11:00');
const isoAtOffsetMin = (mins) =>
  timeMapping.formatUtcMsAsLocalIso(immNowMs + mins * 60_000, AEDT);

const imminentSuiteTasks = [
  makeTask('overdue-1', { due_at: isoAtOffsetMin(-20), snooze_count: 3 }),
  makeTask('imm-14', { due_at: isoAtOffsetMin(14), snooze_count: 0 }),
  makeTask('imm-5', { due_at: isoAtOffsetMin(5), snooze_count: 0 }),
  makeTask('imm-15', { due_at: isoAtOffsetMin(15), snooze_count: 0 }),
  makeTask('far-16', { due_at: isoAtOffsetMin(16), snooze_count: 0 }),
  makeTask('muted-4', { due_at: isoAtOffsetMin(4), snooze_count: 0, carousel_state: 'muted' }),
  makeTask('gentle-3', { due_at: isoAtOffsetMin(3), snooze_count: 0, carousel_state: 'gentle', gentle_mode: true }),
  makeTask('done-2', { due_at: isoAtOffsetMin(2), snooze_count: 0, status: 'done' }),
  makeTask('paused-2', { due_at: isoAtOffsetMin(2), snooze_count: 0, status: 'paused' }),
  makeTask('no-due', { due_at: null, snooze_count: 0 }),
  makeTask('snoozed-10', { due_at: isoAtOffsetMin(10), snooze_count: 2 }),
];

// 12a. Overdue sorts ahead of imminent; imminent sorted soonest due_at first; 4-card cap holds;
//      muted/gentle/done/paused/no-due/far-16/snoozed-10 stay excluded; zero duplicates in list.
const immPart = ordering.partitionTodayTasks(imminentSuiteTasks, immNowMs, 4, null);
assert.deepEqual(
  immPart.carousel.map((t) => t.id),
  ['overdue-1', 'imm-5', 'imm-14', 'imm-15'],
);
const immCarouselIds = new Set(immPart.carousel.map((t) => t.id));
for (const row of immPart.list) {
  assert.ok(!immCarouselIds.has(row.id), `Duplicate task "${row.id}" found in Today list`);
}
assert.ok(immPart.list.some((t) => t.id === 'far-16'), '+16m task must stay in Today list');
assert.ok(immPart.list.some((t) => t.id === 'snoozed-10'), 'Snoozed future task must stay in list until due_at');
assert.ok(immPart.list.some((t) => t.id === 'muted-4'), 'Muted imminent task must remain in list');

// 12b. Pinned card takes slot 0, pushing 4th card cleanly into list (4-card cap + zero duplicates)
const pinnedPart = ordering.partitionTodayTasks(imminentSuiteTasks, immNowMs, 4, 'far-16');
assert.deepEqual(
  pinnedPart.carousel.map((t) => t.id),
  ['far-16', 'overdue-1', 'imm-5', 'imm-14'],
);
assert.ok(pinnedPart.list.some((t) => t.id === 'imm-15'), 'Overflow imminent task must stay in list');

// 12c. Live clock tick: advancing 1 minute brings far-16 (now +15m) into carousel automatically
const singleFar = [makeTask('far-16', { due_at: isoAtOffsetMin(16), snooze_count: 0 })];
assert.equal(ordering.partitionTodayTasks(singleFar, immNowMs, 4, null).carousel.length, 0);
const after1mTick = ordering.partitionTodayTasks(singleFar, immNowMs + 60_000, 4, null);
assert.deepEqual(after1mTick.carousel.map((t) => t.id), ['far-16']);
assert.equal(after1mTick.list.length, 0);

console.log(
  'PASS: timeMapping.ts, ordering.ts, tagLinter.ts & live seed lifecycle verified across AEDT/IST/EST, imminent 15m carousel, exit/mute rules, boomerang guard, 0-snooze triggers, late labels, and ellipsis hygiene.',
);
