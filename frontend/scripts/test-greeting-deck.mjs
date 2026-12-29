/**
 * Pure TypeScript unit tests for frontend/src/core/greetingDeck.ts.
 * Verifies:
 *   1. Frame-0 / offline buildLocalBriefing produces 3-5 varied pairs (<= 26 chars Latin)
 *      with spoken_briefing opening directly with greetings[0] and <= 320 chars
 *   2. GENTLE mode (gentle_mode=true & voice_pack='gentle_only') is strictly tag-free
 *      with zero snooze counts across all voice packs
 *   3. All-zero-snooze non-empty carousel is tag-free
 *   4. Empty carousel ("all clear") produces disbelief briefing in normal mode & calm in gentle
 *   5. buildBriefingRequestFromState & buildBriefingCacheKey session caching invariants
 *   6. pickNextGreetingIndex cycles through deck without repeating back-to-back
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
const tagLinter = loadTsModule('tagLinter.ts', { './types': types });
const voicePacks = loadTsModule('voicePacks.ts', {
  './timeMapping': timeMapping,
  './types': types,
});
const greetingDeck = loadTsModule('greetingDeck.ts', {
  './ordering': ordering,
  './tagLinter': tagLinter,
  './timeMapping': timeMapping,
  './types': types,
  './voicePacks': voicePacks,
});

const {
  buildBriefingCacheKey,
  buildBriefingRequestFromState,
  buildLocalBriefing,
  pickNextGreetingIndex,
} = greetingDeck;

// 1. Active sarcastic carousel briefing (deadpan_en)
const activeReq = {
  voice_pack: 'deadpan_en',
  language_code: 'en-IN',
  native_script: true,
  local_hour: 19,
  done_today: 2,
  snoozes_today: 7,
  top_excuse: 'stuck in traffic',
  gentle_mode: false,
  habits: [{ name: 'Water', done: 3, target: 8 }],
  carousel_tasks: [
    {
      id: 't1',
      title: 'Bring parcel inside from front door',
      snooze_count: 4,
      minutes_overdue: 35,
      group_name: 'Chores',
      gentle_mode: false,
    },
    {
      id: 't2',
      title: 'Reply to landlord about lease',
      snooze_count: 3,
      minutes_overdue: 120,
      group_name: 'People & Admin',
      gentle_mode: false,
    },
  ],
};

const activeRes = buildLocalBriefing(activeReq);
assert.ok(activeRes.greetings.length >= 3 && activeRes.greetings.length <= 5);
for (const g of activeRes.greetings) {
  const combined = g.lead + g.tail;
  assert.ok(combined.length > 0 && combined.length <= 26, `Pair too long: "${combined}" (${combined.length})`);
  assert.ok(!combined.includes('... ...'));
  assert.ok(!combined.includes('<') && !combined.includes('['));
}
const openingLine = activeRes.greetings[0].lead + activeRes.greetings[0].tail;
assert.ok(
  activeRes.spoken_briefing.startsWith(openingLine),
  `Expected spoken_briefing to open with "${openingLine}", got "${activeRes.spoken_briefing}"`,
);
assert.ok(activeRes.spoken_briefing.length <= 320);
assert.equal(activeRes.lint.valid, true);
assert.ok(!activeRes.spoken_briefing_ui.includes('<') && !activeRes.spoken_briefing_ui.includes('['));

// 2. GENTLE mode across all packs (gentle_mode=true & gentle_only): zero tags, zero snooze counts
const TAMIL_RE = /[\u0B80-\u0BFF]/;
for (const pack of ['deadpan_en', 'hinglish_drama', 'tanglish_banter', 'gentle_only']) {
  for (const nativeScript of [true, false]) {
    const lang = pack === 'hinglish_drama' ? 'hi-IN' : pack === 'tanglish_banter' ? 'ta-IN' : 'en-IN';
    const gentleRes = buildLocalBriefing({
      ...activeReq,
      voice_pack: pack,
      language_code: lang,
      native_script: nativeScript,
      gentle_mode: pack !== 'gentle_only',
    });
    assert.ok(gentleRes.greetings.length >= 3 && gentleRes.greetings.length <= 5);
    for (const g of gentleRes.greetings) {
      const combined = g.lead + g.tail;
      assert.ok(!combined.includes('<') && !combined.includes('['));
      assert.ok(!/snooze/i.test(combined));
      if (pack === 'tanglish_banter') {
        assert.ok(!TAMIL_RE.test(combined), `Tamil leaked in Tanglish gentle greeting: ${combined}`);
      }
    }
    assert.ok(!gentleRes.spoken_briefing.includes('<') && !gentleRes.spoken_briefing.includes('['));
    assert.ok(!/snooze/i.test(gentleRes.spoken_briefing));
    if (pack === 'tanglish_banter') {
      assert.ok(TAMIL_RE.test(gentleRes.spoken_briefing), 'Tanglish gentle TTS must be native Tamil');
      assert.ok(!TAMIL_RE.test(gentleRes.spoken_briefing_ui), 'Tanglish gentle UI must be Romanized');
    } else {
      assert.equal(gentleRes.spoken_briefing, gentleRes.spoken_briefing_ui);
    }
    assert.equal(gentleRes.lint.valid, true);
  }
}

// 2b. Dual-track Tanglish across ALL briefing scenarios (active, all-clear, zero-snooze, gentle)
//     and BOTH native_script=true & native_script=false: audio=native Tamil, visual=Romanized only
for (const nativeScript of [true, false]) {
  for (const scenario of [
    { name: 'active', req: { ...activeReq, voice_pack: 'tanglish_banter', language_code: 'ta-IN', native_script: nativeScript } },
    { name: 'all_clear', req: { ...activeReq, voice_pack: 'tanglish_banter', language_code: 'ta-IN', native_script: nativeScript, carousel_tasks: [] } },
    {
      name: 'zero_snooze',
      req: {
        ...activeReq,
        voice_pack: 'tanglish_banter',
        language_code: 'ta-IN',
        native_script: nativeScript,
        snoozes_today: 0,
        carousel_tasks: [{ id: 'tz', title: 'Take vitamin D', snooze_count: 0, minutes_overdue: 0, group_name: 'Personal', gentle_mode: false }],
      },
    },
    { name: 'gentle', req: { ...activeReq, voice_pack: 'tanglish_banter', language_code: 'ta-IN', native_script: nativeScript, gentle_mode: true } },
  ]) {
    const res = buildLocalBriefing(scenario.req);
    assert.ok(TAMIL_RE.test(res.spoken_briefing), `Expected native Tamil TTS in ${scenario.name} (native=${nativeScript})`);
    assert.ok(!TAMIL_RE.test(res.spoken_briefing_ui), `Tamil leaked into spoken_briefing_ui in ${scenario.name}`);
    for (const g of res.greetings) {
      assert.ok(!TAMIL_RE.test(g.lead + g.tail), `Tamil leaked into greetings in ${scenario.name}: ${g.lead}${g.tail}`);
    }
  }
}

// 2c. VOICE_PACKS.tanglish_banter dual-track audit: every .ui has zero Tamil Unicode, every .tts has Tamil
const taPack = voicePacks.VOICE_PACKS.tanglish_banter;
const taVariants = [
  taPack.greeting(false),
  taPack.greeting(true),
  taPack.calmPreview('Pay Wi-Fi bill', '8 PM'),
  taPack.calmPreview('Pay Wi-Fi bill', null),
  taPack.sarcasticNudge('Pay Wi-Fi bill'),
  taPack.roastPreview('Pay Wi-Fi bill', 'gentle'),
  taPack.roastPreview('Pay Wi-Fi bill', 'medium'),
  taPack.roastPreview('Pay Wi-Fi bill', 'brutal'),
  taPack.carouselReply('later'),
  taPack.carouselReply('much'),
  taPack.carouselReply('busy'),
  taPack.carouselReply('gentle'),
];
for (const v of taVariants) {
  assert.ok(!TAMIL_RE.test(v.ui), `Tamil Unicode found in tanglish_banter .ui: ${v.ui}`);
  assert.ok(TAMIL_RE.test(v.tts), `Expected native Tamil in tanglish_banter .tts: ${v.tts}`);
  assert.ok(TAMIL_RE.test(voicePacks.selectScriptText(v, false)), 'selectScriptText must keep native Tamil for tanglish_banter');
}

// 3. All-zero-snooze non-empty carousel -> calm & strictly tag-free
const zeroSnoozeRes = buildLocalBriefing({
  ...activeReq,
  snoozes_today: 0,
  carousel_tasks: [
    {
      id: 'tz',
      title: 'Take vitamin D',
      snooze_count: 0,
      minutes_overdue: 0,
      group_name: 'Personal',
      gentle_mode: false,
    },
  ],
});
assert.ok(!zeroSnoozeRes.spoken_briefing.includes('<') && !zeroSnoozeRes.spoken_briefing.includes('['));
assert.equal(zeroSnoozeRes.lint.valid, true);

// 4. Empty carousel ("all clear") -> sarcastic disbelief in normal mode, calm in gentle mode
const clearRes = buildLocalBriefing({
  ...activeReq,
  snoozes_today: 0,
  carousel_tasks: [],
});
assert.ok(clearRes.greetings.length >= 3);
assert.ok(clearRes.spoken_briefing.startsWith(clearRes.greetings[0].lead + clearRes.greetings[0].tail));
assert.ok(/suspicious/i.test(clearRes.spoken_briefing));
assert.equal(clearRes.lint.valid, true);

const clearGentleRes = buildLocalBriefing({
  ...activeReq,
  voice_pack: 'gentle_only',
  gentle_mode: true,
  local_hour: 23,
  carousel_tasks: [],
});
assert.ok(!/suspicious/i.test(clearGentleRes.spoken_briefing));
assert.ok(!clearGentleRes.spoken_briefing.includes('<') && !clearGentleRes.spoken_briefing.includes('['));

// 5. buildBriefingRequestFromState & buildBriefingCacheKey stability
const nowMs = Date.parse('2026-12-29T08:00:00Z'); // 19:00 AEDT (+11:00 -> +660)
const sampleTasks = [
  {
    id: 'a1',
    title: 'Bring parcel inside',
    group_name: 'Chores',
    due_at: '2026-12-29T18:20:00+11:00',
    important: true,
    roast_level: 'brutal',
    snooze_count: 4,
    status: 'open',
    gentle_mode: false,
    carousel_state: 'ask',
    smallest_step: null,
    notes: null,
    created_at: '2026-12-29T01:00:00Z',
    updated_at: '2026-12-29T01:00:00Z',
    completed_at: null,
  },
  {
    id: 'd1',
    title: 'Morning coffee',
    group_name: 'Personal',
    due_at: '2026-12-29T09:00:00+11:00',
    important: false,
    roast_level: 'medium',
    snooze_count: 0,
    status: 'done',
    gentle_mode: false,
    carousel_state: 'ask',
    smallest_step: null,
    notes: null,
    created_at: '2026-12-29T00:00:00Z',
    updated_at: '2026-12-29T02:00:00Z',
    completed_at: '2026-12-29T02:00:00Z',
  },
];

const derivedReq = buildBriefingRequestFromState({
  tasks: sampleTasks,
  habits: [{ id: 'water', title: 'Water', count: 4, target: 8 }],
  insights: {
    total_tasks: 2,
    open_tasks: 1,
    done_tasks: 1,
    dodged_tasks: 1,
    total_snoozes: 4,
    total_answered: 1,
    action_rate_24h: 0.5,
    bucket_conversions: [],
    recent_events: [
      {
        id: 'e1',
        task_id: 'a1',
        event_type: 'excuse_reply',
        excuse_text: 'stuck in traffic',
        excuse_bucket: 'later',
        gentle_mode: false,
        created_at: '2026-12-29T05:00:00Z',
      },
    ],
  },
  voiceSettings: voicePacks.DEFAULT_VOICE_SETTINGS,
  nowMs,
  tzOffsetMinutes: 660,
});

assert.equal(derivedReq.local_hour, 19);
assert.equal(derivedReq.done_today, 1);
assert.equal(derivedReq.snoozes_today, 4);
assert.equal(derivedReq.top_excuse, 'stuck in traffic');
assert.equal(derivedReq.carousel_tasks.length, 1);
assert.equal(derivedReq.carousel_tasks[0].minutes_overdue, 40);

const k1 = buildBriefingCacheKey(derivedReq);
const k2 = buildBriefingCacheKey({ ...derivedReq });
const k3 = buildBriefingCacheKey({ ...derivedReq, done_today: 2 });
const k4 = buildBriefingCacheKey({ ...derivedReq, voice_pack: 'tanglish_banter' });
assert.equal(k1, k2);
assert.notEqual(k1, k3);
assert.notEqual(k1, k4);

// 6. pickNextGreetingIndex never repeats back-to-back for total > 1
for (const total of [2, 3, 4, 5]) {
  let idx = 0;
  const visited = new Set([idx]);
  for (let step = 0; step < total; step += 1) {
    const next = pickNextGreetingIndex(idx, total);
    assert.notEqual(next, idx, `Back-to-back repeat at total=${total}`);
    visited.add(next);
    idx = next;
  }
  assert.equal(visited.size, total);
}
assert.equal(pickNextGreetingIndex(0, 1), 0);

// 7. Imminent zero-snooze task (+8m) enters carousel_tasks with minutes_overdue === 0,
//    produces calm tag-free local briefing, and keeps Tanglish UI 100% Romanized
const imminentOnlyTasks = [
  {
    id: 'imm-vit',
    title: 'Take vitamin D',
    group_name: 'Personal',
    due_at: '2026-12-29T19:08:00+11:00', // +8m from nowMs (19:00 AEDT)
    important: false,
    roast_level: 'medium',
    snooze_count: 0,
    status: 'open',
    gentle_mode: false,
    carousel_state: 'ask',
    smallest_step: null,
    notes: null,
    created_at: '2026-12-29T01:00:00Z',
    updated_at: '2026-12-29T01:00:00Z',
    completed_at: null,
  },
];
const immDerivedTa = buildBriefingRequestFromState({
  tasks: imminentOnlyTasks,
  habits: [],
  insights: null,
  voiceSettings: { ...voicePacks.DEFAULT_VOICE_SETTINGS, packId: 'tanglish_banter' },
  nowMs,
  tzOffsetMinutes: 660,
});
assert.equal(immDerivedTa.carousel_tasks.length, 1);
assert.equal(immDerivedTa.carousel_tasks[0].id, 'imm-vit');
assert.equal(immDerivedTa.carousel_tasks[0].minutes_overdue, 0);
assert.equal(immDerivedTa.carousel_tasks[0].snooze_count, 0);

const immBriefTa = buildLocalBriefing(immDerivedTa);
assert.ok(!immBriefTa.spoken_briefing.includes('<') && !immBriefTa.spoken_briefing.includes('['));
assert.ok(TAMIL_RE.test(immBriefTa.spoken_briefing), 'Tanglish imminent TTS must be native Tamil');
assert.ok(!TAMIL_RE.test(immBriefTa.spoken_briefing_ui), 'Tanglish imminent UI must be Romanized');
for (const g of immBriefTa.greetings) {
  assert.ok(!TAMIL_RE.test(g.lead + g.tail));
}
assert.equal(immBriefTa.lint.valid, true);

// 8. Tamil (tanglish_banter) defaults: gokul_ta_narration, pace 1.20, loudness 1.70
//    while deadpan_en, hinglish_drama, and gentle_only remain untouched.
assert.equal(taPack.primarySpeaker, 'gokul_ta_narration');
assert.equal(taPack.gentleSpeaker, 'gokul_ta_narration');
assert.equal(taPack.whisperSpeaker, 'gokul_ta_narration');
assert.equal(taPack.defaultPace, 1.2);
assert.equal(taPack.defaultLoudness, 1.7);
assert.equal(types.BULBUL_PRO_SPEAKERS.has('gokul_ta_narration'), true);

for (const [id, expectedSpeaker] of [
  ['deadpan_en', 'dev_en_recovery'],
  ['hinglish_drama', 'ritu_hi_social_lively'],
  ['gentle_only', 'simran_en_therapist'],
]) {
  const p = voicePacks.VOICE_PACKS[id];
  assert.equal(p.primarySpeaker, expectedSpeaker);
  assert.equal(p.defaultPace, 1.0);
  assert.equal(p.defaultLoudness, 1.0);
}

// 9. Exact-match hydratePreferences migration helper upgrades only exact legacy Tanglish defaults
const legacyTanglish = {
  packId: 'tanglish_banter',
  speaker: 'aravind_ta_suspense',
  pace: 1.06,
  loudness: 1.0,
};
const upgraded = voicePacks.migrateLegacyVoiceSettings(legacyTanglish);
assert.equal(upgraded.speaker, 'gokul_ta_narration');
assert.equal(upgraded.pace, 1.2);
assert.equal(upgraded.loudness, 1.7);

// User-customized Tanglish settings MUST NOT be overwritten
const customPace = { ...legacyTanglish, pace: 1.14 };
assert.deepEqual(voicePacks.migrateLegacyVoiceSettings(customPace), customPace);
const customLoudness = { ...legacyTanglish, loudness: 1.4 };
assert.deepEqual(voicePacks.migrateLegacyVoiceSettings(customLoudness), customLoudness);
const customSpeaker = { ...legacyTanglish, speaker: 'dev_en_recovery' };
assert.deepEqual(voicePacks.migrateLegacyVoiceSettings(customSpeaker), customSpeaker);

// Non-Tanglish packs MUST NOT be modified
const enSaved = {
  packId: 'deadpan_en',
  speaker: 'dev_en_recovery',
  pace: 1.0,
  loudness: 1.0,
};
assert.deepEqual(voicePacks.migrateLegacyVoiceSettings(enSaved), enSaved);

console.log('PASS: greetingDeck.ts verified across local fallback, GENTLE floor, imminent carousel, Tanglish Gokul defaults/migration, caching, and cycling.');
