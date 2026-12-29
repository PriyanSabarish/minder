/**
 * Pure TypeScript unit test for frontend/src/core/livingCardMachine.ts.
 * Verifies:
 *   1. Strict 1-turn invariant (SPEAKING_CLOSER / CONFIRMED never re-open mic)
 *   2. Safari AWAITING_AUDIO_UNLOCK -> USER_UNLOCKED_AUDIO -> SPEAKING_ROAST -> ARMING_MIC -> LISTENING
 *   3. Global SILENT_ESCAPE transitions to IDLE & clears spotlight from EVERY state
 *   4. Gentle mode & MUTED_FALLBACK / unclear transitions
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const machinePath = path.resolve(__dirname, '../src/core/livingCardMachine.ts');

const source = fs.readFileSync(machinePath, 'utf8');
const transpiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText;

const mod = { exports: {} };
const fn = new Function('exports', 'module', transpiled);
fn(mod.exports, mod);

const {
  createInitialLivingCardContext,
  transitionLivingCard,
} = mod.exports;

// 1. Happy 1-turn flow + strict 1-turn cap (no mic re-open after closer)
//    START_VOICE enters LOADING_ROAST; SPEAKING_ROAST is only entered on AUDIO_STARTED.
let ctx = createInitialLivingCardContext();
assert.equal(ctx.state, 'IDLE');

ctx = transitionLivingCard(ctx, {
  type: 'START_VOICE',
  taskId: 't1',
  spotlight: false,
  roastText: 'Three snoozes!',
  roastTone: 'roast',
  roastGentle: false,
});
assert.equal(ctx.state, 'LOADING_ROAST');
assert.equal(ctx.spotlight, false);

// TTS_ENDED cannot fire prematurely from LOADING_ROAST before real audio starts
assert.equal(
  transitionLivingCard(ctx, { type: 'TTS_ENDED', handsFreeReply: true }).state,
  'LOADING_ROAST',
);

ctx = transitionLivingCard(ctx, { type: 'AUDIO_STARTED' });
assert.equal(ctx.state, 'SPEAKING_ROAST');

ctx = transitionLivingCard(ctx, { type: 'TTS_ENDED', handsFreeReply: true });
assert.equal(ctx.state, 'ARMING_MIC');

ctx = transitionLivingCard(ctx, { type: 'ARM_COMPLETE' });
assert.equal(ctx.state, 'LISTENING');

ctx = transitionLivingCard(ctx, { type: 'SILENCE_STOP' });
assert.equal(ctx.state, 'PROCESSING_REPLY');

ctx = transitionLivingCard(ctx, {
  type: 'TRANSCRIPT_HEARD',
  heard: '10 mins la panren',
});
assert.equal(ctx.heard, '10 mins la panren');

ctx = transitionLivingCard(ctx, {
  type: 'REPLY_RESOLVED',
  action: 'reschedule',
  verdictLabel: '✓ Moved to 7:55 PM',
  closerText: 'Fair enough.',
  closerUI: 'Fair enough.',
  hasCloserAudio: true,
});
assert.equal(ctx.state, 'SPEAKING_CLOSER');

// Invariant: SPEAKING_CLOSER MUST NEVER transition to ARMING_MIC or LISTENING
for (const forbiddenEv of [
  { type: 'TTS_ENDED', handsFreeReply: true },
  { type: 'ARM_COMPLETE' },
  { type: 'MANUAL_RETRY' },
]) {
  const after = transitionLivingCard(ctx, forbiddenEv);
  assert.equal(after.state, 'SPEAKING_CLOSER');
}

ctx = transitionLivingCard(ctx, { type: 'CLOSER_ENDED' });
assert.equal(ctx.state, 'CONFIRMED');

// Invariant: CONFIRMED MUST NEVER transition to ARMING_MIC or LISTENING
for (const forbiddenEv of [
  { type: 'TTS_ENDED', handsFreeReply: true },
  { type: 'ARM_COMPLETE' },
  { type: 'MANUAL_RETRY' },
]) {
  const after = transitionLivingCard(ctx, forbiddenEv);
  assert.equal(after.state, 'CONFIRMED');
}

ctx = transitionLivingCard(ctx, { type: 'AUTO_SETTLE' });
assert.equal(ctx.state, 'IDLE');
assert.equal(ctx.spotlight, false);

// 2. Safari autoplay unlock resume path (blocked from LOADING_ROAST -> AWAITING_AUDIO_UNLOCK)
let safari = transitionLivingCard(createInitialLivingCardContext(), {
  type: 'START_VOICE',
  taskId: 't2',
  spotlight: false,
  roastText: 'Wake up!',
  roastTone: 'roast',
  roastGentle: false,
});
assert.equal(safari.state, 'LOADING_ROAST');
safari = transitionLivingCard(safari, { type: 'AUTOPLAY_BLOCKED' });
assert.equal(safari.state, 'AWAITING_AUDIO_UNLOCK');
assert.equal(safari.spotlight, false);

safari = transitionLivingCard(safari, { type: 'USER_UNLOCKED_AUDIO' });
assert.equal(safari.state, 'LOADING_ROAST');
safari = transitionLivingCard(safari, { type: 'AUDIO_STARTED' });
assert.equal(safari.state, 'SPEAKING_ROAST');
safari = transitionLivingCard(safari, { type: 'TTS_ENDED', handsFreeReply: true });
assert.equal(safari.state, 'ARMING_MIC');
safari = transitionLivingCard(safari, { type: 'ARM_COMPLETE' });
assert.equal(safari.state, 'LISTENING');

// 2b. Blocked autoplay from SPEAKING_ROAST also transitions cleanly to AWAITING_AUDIO_UNLOCK,
//     while real media/decode failures (AUDIO_FAILED) route to MUTED_FALLBACK (never stuck speaking).
let blockedLate = transitionLivingCard(createInitialLivingCardContext(), {
  type: 'START_VOICE',
  taskId: 't2b',
  spotlight: false,
  roastText: 'Hello',
  roastTone: 'calm',
  roastGentle: false,
});
blockedLate = transitionLivingCard(blockedLate, { type: 'AUDIO_STARTED' });
assert.equal(blockedLate.state, 'SPEAKING_ROAST');
blockedLate = transitionLivingCard(blockedLate, { type: 'AUTOPLAY_BLOCKED' });
assert.equal(blockedLate.state, 'AWAITING_AUDIO_UNLOCK');

let failedMedia = transitionLivingCard(createInitialLivingCardContext(), {
  type: 'START_VOICE',
  taskId: 't2c',
  spotlight: false,
  roastText: 'Hello',
  roastTone: 'calm',
  roastGentle: false,
});
failedMedia = transitionLivingCard(failedMedia, { type: 'AUDIO_FAILED' });
assert.equal(failedMedia.state, 'MUTED_FALLBACK');

// 3. Hands-free OFF -> MUTED_FALLBACK; unclear / no_speech -> MUTED_FALLBACK -> MANUAL_RETRY -> LISTENING
let hfOff = transitionLivingCard(createInitialLivingCardContext(), {
  type: 'START_VOICE',
  taskId: 't3',
  spotlight: false,
  roastText: 'Hey.',
  roastTone: 'tease',
  roastGentle: false,
});
hfOff = transitionLivingCard(hfOff, { type: 'AUDIO_STARTED' });
hfOff = transitionLivingCard(hfOff, { type: 'TTS_ENDED', handsFreeReply: false });
assert.equal(hfOff.state, 'MUTED_FALLBACK');
hfOff = transitionLivingCard(hfOff, { type: 'MANUAL_RETRY' });
assert.equal(hfOff.state, 'LISTENING');
hfOff = transitionLivingCard(hfOff, { type: 'NO_SPEECH_TIMEOUT' });
assert.equal(hfOff.state, 'MUTED_FALLBACK');

let unclear = transitionLivingCard(createInitialLivingCardContext(), {
  type: 'START_TEXT_PROCESSING',
  taskId: 't4',
  heard: 'hmm',
});
unclear = transitionLivingCard(unclear, { type: 'REPLY_UNCLEAR' });
assert.equal(unclear.state, 'MUTED_FALLBACK');

// 4. Gentle stays calm until explicit SILENT_ESCAPE
let gentle = transitionLivingCard(createInitialLivingCardContext(), {
  type: 'START_TEXT_PROCESSING',
  taskId: 't5',
  heard: 'Not okay tonight',
  spotlight: true,
});
gentle = transitionLivingCard(gentle, {
  type: 'REPLY_GENTLE',
  closerText: 'Rest tonight.',
  closerUI: 'Rest tonight.',
  showHelpline: true,
});
assert.equal(gentle.state, 'GENTLE');
assert.equal(gentle.showHelpline, true);
assert.equal(transitionLivingCard(gentle, { type: 'AUTO_SETTLE' }).state, 'GENTLE');

// 5. Global SILENT_ESCAPE invariant across ALL 11 states
const ALL_STATES = [
  'IDLE',
  'LOADING_ROAST',
  'AWAITING_AUDIO_UNLOCK',
  'SPEAKING_ROAST',
  'ARMING_MIC',
  'LISTENING',
  'PROCESSING_REPLY',
  'SPEAKING_CLOSER',
  'CONFIRMED',
  'GENTLE',
  'MUTED_FALLBACK',
];
const ESCAPES = ['done', 'snooze15', 'mute', 'tomorrow', 'close'];

for (const st of ALL_STATES) {
  for (const esc of ESCAPES) {
    const seeded = {
      ...createInitialLivingCardContext(),
      state: st,
      activeTaskId: st === 'IDLE' ? null : 't-any',
      spotlight: true,
    };
    const escaped = transitionLivingCard(seeded, {
      type: 'SILENT_ESCAPE',
      escape: esc,
    });
    assert.equal(escaped.state, 'IDLE', `SILENT_ESCAPE(${esc}) failed from ${st}`);
    assert.equal(escaped.spotlight, false);
    assert.equal(escaped.activeTaskId, null);
  }
}

console.log('PASS: livingCardMachine.ts verified across all 11 states and invariants.');
