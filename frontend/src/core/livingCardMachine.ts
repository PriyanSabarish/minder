/**
 * Pure TypeScript 1-turn Living Roast Card state machine (zero DOM/browser/React/CSS/fetch imports).
 *
 * Invariants:
 * 1. Strict 1-turn cap: SPEAKING_CLOSER and CONFIRMED NEVER transition back to ARMING_MIC or LISTENING.
 * 2. Global silent escape: SILENT_ESCAPE transitions immediately to IDLE from ANY state.
 * 3. Spotlight tracking: tracks whether launched in spotlight mode (Mom Banner / iOS Web Push) vs in-place.
 * 4. Safari autoplay unlock: START_VOICE enters LOADING_ROAST; SPEAKING_ROAST is only entered
 *    on AUDIO_STARTED once real playback begins. AUTOPLAY_BLOCKED from LOADING_ROAST or
 *    SPEAKING_ROAST -> AWAITING_AUDIO_UNLOCK; USER_UNLOCKED_AUDIO -> LOADING_ROAST ->
 *    AUDIO_STARTED -> SPEAKING_ROAST -> ARMING_MIC -> LISTENING.
 */

import type { NudgeReplyAction, TaskRecord, ToneMode } from './types';

export type LivingCardState =
  | 'IDLE'
  | 'LOADING_ROAST'
  | 'AWAITING_AUDIO_UNLOCK'
  | 'SPEAKING_ROAST'
  | 'ARMING_MIC'
  | 'LISTENING'
  | 'PROCESSING_REPLY'
  | 'SPEAKING_CLOSER'
  | 'CONFIRMED'
  | 'GENTLE'
  | 'MUTED_FALLBACK';

export type SilentEscapeKind = 'done' | 'snooze15' | 'mute' | 'tomorrow' | 'close';

export interface LivingCardContext {
  state: LivingCardState;
  activeTaskId: string | null;
  spotlight: boolean;
  heard: string;
  verdictLabel: string;
  closerText: string;
  closerUI: string;
  showHelpline: boolean;
  lastAction: NudgeReplyAction | null;
  roastText: string;
  roastTone: ToneMode;
  roastGentle: boolean;
  /** Held task update for action="done" so the card stays mounted during closer + hold. */
  deferredDoneTask: TaskRecord | null;
}

export type LivingCardEvent =
  | {
      type: 'START_VOICE';
      taskId: string;
      spotlight: boolean;
      roastText: string;
      roastTone: ToneMode;
      roastGentle: boolean;
    }
  | { type: 'AUDIO_STARTED' }
  | { type: 'AUDIO_FAILED' }
  | { type: 'AUTOPLAY_BLOCKED' }
  | { type: 'USER_UNLOCKED_AUDIO' }
  | { type: 'TTS_ENDED'; handsFreeReply: boolean }
  | { type: 'ARM_COMPLETE' }
  | { type: 'SILENCE_STOP' }
  | { type: 'MANUAL_STOP' }
  | { type: 'NO_SPEECH_TIMEOUT' }
  | { type: 'MIC_UNAVAILABLE' }
  | { type: 'TRANSCRIPT_HEARD'; heard: string }
  | {
      type: 'REPLY_RESOLVED';
      action: Exclude<NudgeReplyAction, 'gentle' | 'unclear'>;
      verdictLabel: string;
      closerText: string;
      closerUI: string;
      hasCloserAudio: boolean;
      deferredDoneTask?: TaskRecord | null;
    }
  | {
      type: 'REPLY_GENTLE';
      closerText: string;
      closerUI: string;
      showHelpline: boolean;
    }
  | { type: 'REPLY_UNCLEAR' }
  | { type: 'CLOSER_ENDED' }
  | { type: 'AUTO_SETTLE' }
  | { type: 'MANUAL_RETRY' }
  | { type: 'SILENT_ESCAPE'; escape: SilentEscapeKind }
  | {
      type: 'START_TEXT_PROCESSING';
      taskId: string;
      heard: string;
      spotlight?: boolean;
    };

export const INITIAL_LIVING_CARD_CONTEXT: LivingCardContext = {
  state: 'IDLE',
  activeTaskId: null,
  spotlight: false,
  heard: '',
  verdictLabel: '',
  closerText: '',
  closerUI: '',
  showHelpline: false,
  lastAction: null,
  roastText: '',
  roastTone: 'roast',
  roastGentle: false,
  deferredDoneTask: null,
};

export function createInitialLivingCardContext(): LivingCardContext {
  return { ...INITIAL_LIVING_CARD_CONTEXT };
}

export function isLivingCardActive(ctx: LivingCardContext): boolean {
  return ctx.state !== 'IDLE' && ctx.activeTaskId !== null;
}

export function transitionLivingCard(
  ctx: LivingCardContext,
  event: LivingCardEvent,
): LivingCardContext {
  // Invariant 2: Global silent escape transitions immediately to IDLE from ANY state.
  if (event.type === 'SILENT_ESCAPE') {
    return createInitialLivingCardContext();
  }

  switch (event.type) {
    case 'START_VOICE': {
      // Allow starting from IDLE, MUTED_FALLBACK, or launching a newly pinned task.
      // Enter LOADING_ROAST first; SPEAKING_ROAST is entered only once real audio playback starts.
      return {
        ...createInitialLivingCardContext(),
        state: 'LOADING_ROAST',
        activeTaskId: event.taskId,
        spotlight: event.spotlight,
        roastText: event.roastText,
        roastTone: event.roastTone,
        roastGentle: event.roastGentle,
      };
    }

    case 'START_TEXT_PROCESSING': {
      return {
        ...createInitialLivingCardContext(),
        state: 'PROCESSING_REPLY',
        activeTaskId: event.taskId,
        spotlight: event.spotlight ?? ctx.spotlight,
        heard: event.heard,
      };
    }

    case 'AUDIO_STARTED': {
      if (ctx.state !== 'LOADING_ROAST') {
        return ctx;
      }
      return {
        ...ctx,
        state: 'SPEAKING_ROAST',
      };
    }

    case 'AUDIO_FAILED': {
      if (ctx.state !== 'LOADING_ROAST' && ctx.state !== 'SPEAKING_ROAST') {
        return ctx;
      }
      return {
        ...ctx,
        state: 'MUTED_FALLBACK',
      };
    }

    case 'AUTOPLAY_BLOCKED': {
      if (ctx.state !== 'LOADING_ROAST' && ctx.state !== 'SPEAKING_ROAST') {
        return ctx;
      }
      return {
        ...ctx,
        state: 'AWAITING_AUDIO_UNLOCK',
      };
    }

    case 'USER_UNLOCKED_AUDIO': {
      if (ctx.state !== 'AWAITING_AUDIO_UNLOCK') {
        return ctx;
      }
      return {
        ...ctx,
        state: 'LOADING_ROAST',
      };
    }

    case 'TTS_ENDED': {
      if (ctx.state !== 'SPEAKING_ROAST') {
        return ctx;
      }
      return {
        ...ctx,
        state: event.handsFreeReply ? 'ARMING_MIC' : 'MUTED_FALLBACK',
      };
    }

    case 'ARM_COMPLETE': {
      if (ctx.state !== 'ARMING_MIC') {
        return ctx;
      }
      return {
        ...ctx,
        state: 'LISTENING',
      };
    }

    case 'SILENCE_STOP':
    case 'MANUAL_STOP': {
      if (ctx.state !== 'LISTENING') {
        return ctx;
      }
      return {
        ...ctx,
        state: 'PROCESSING_REPLY',
      };
    }

    case 'NO_SPEECH_TIMEOUT':
    case 'MIC_UNAVAILABLE': {
      if (ctx.state !== 'LISTENING' && ctx.state !== 'ARMING_MIC') {
        return ctx;
      }
      return {
        ...ctx,
        state: 'MUTED_FALLBACK',
      };
    }

    case 'TRANSCRIPT_HEARD': {
      if (ctx.state !== 'PROCESSING_REPLY') {
        return ctx;
      }
      return {
        ...ctx,
        heard: event.heard,
      };
    }

    case 'REPLY_RESOLVED': {
      if (ctx.state !== 'PROCESSING_REPLY') {
        return ctx;
      }
      return {
        ...ctx,
        state: event.hasCloserAudio ? 'SPEAKING_CLOSER' : 'CONFIRMED',
        lastAction: event.action,
        verdictLabel: event.verdictLabel,
        closerText: event.closerText,
        closerUI: event.closerUI,
        showHelpline: false,
        deferredDoneTask: event.deferredDoneTask ?? null,
      };
    }

    case 'REPLY_GENTLE': {
      if (ctx.state !== 'PROCESSING_REPLY') {
        return ctx;
      }
      return {
        ...ctx,
        state: 'GENTLE',
        lastAction: 'gentle',
        verdictLabel: 'Gentle mode',
        closerText: event.closerText,
        closerUI: event.closerUI,
        showHelpline: event.showHelpline,
        roastGentle: true,
        deferredDoneTask: null,
      };
    }

    case 'REPLY_UNCLEAR': {
      if (ctx.state !== 'PROCESSING_REPLY') {
        return ctx;
      }
      return {
        ...ctx,
        state: 'MUTED_FALLBACK',
        lastAction: 'unclear',
      };
    }

    case 'CLOSER_ENDED': {
      // Invariant 1 (Strict 1-turn cap): SPEAKING_CLOSER ONLY transitions to CONFIRMED,
      // NEVER back to ARMING_MIC or LISTENING.
      if (ctx.state !== 'SPEAKING_CLOSER') {
        return ctx;
      }
      return {
        ...ctx,
        state: 'CONFIRMED',
      };
    }

    case 'AUTO_SETTLE': {
      // Invariant 1: CONFIRMED settles to IDLE, never back to mic.
      if (ctx.state !== 'CONFIRMED') {
        return ctx;
      }
      return createInitialLivingCardContext();
    }

    case 'MANUAL_RETRY': {
      // Only allowed from MUTED_FALLBACK (never from SPEAKING_CLOSER or CONFIRMED).
      if (ctx.state !== 'MUTED_FALLBACK') {
        return ctx;
      }
      return {
        ...ctx,
        state: 'LISTENING',
        heard: '',
      };
    }

    default:
      return ctx;
  }
}
