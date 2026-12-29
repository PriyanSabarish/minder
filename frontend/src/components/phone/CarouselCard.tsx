import { useEffect, useMemo, useRef } from 'react';

import {
  escapeLivingCard,
  launchLivingCard,
  playCardRoastAudio,
  retryLivingCardMic,
  subscribeLiveRms,
  tapWaveformToSend,
  unlockAudioForGesture,
  unlockLivingCardAudio,
} from '../../adapters/ttsController';
import { useLiveClock } from '../../adapters/useLiveClock';
import type { LivingCardState } from '../../core/livingCardMachine';
import { useRoastStore } from '../../core/store';
import { collapseRepeatedEllipses, stripBulbulTags } from '../../core/tagLinter';
import { formatDueLabel, formatLateLabel } from '../../core/timeMapping';
import type { TaskRecord } from '../../core/types';
import { getVoicePack } from '../../core/voicePacks';

interface CarouselCardProps {
  task: TaskRecord;
  cardIndex: number;
  totalCards: number;
  isExiting: boolean;
  onBeginExit: (taskId: string, onAfterAnimation: () => Promise<void>) => void;
  onHeightChange: () => void;
  onAdvanceNext: () => void;
  shouldIgnoreTap?: () => boolean;
}

const WAVE_5 = [0, 1, 2, 3, 4] as const;
const WAVE_11 = Array.from({ length: 11 }, (_, i) => i);

export function CarouselCard({
  task,
  cardIndex,
  totalCards,
  isExiting,
  onBeginExit,
  onHeightChange,
  onAdvanceNext,
  shouldIgnoreTap,
}: CarouselCardProps) {
  const livingCard = useRoastStore((s) => s.livingCard);
  const carouselScripts = useRoastStore((s) => s.carouselScripts);
  const voiceSettings = useRoastStore((s) => s.voiceSettings);
  const audioStatus = useRoastStore((s) => s.audioStatus);
  const activeClipId = useRoastStore((s) => s.activeClipId);

  const isActiveCard = livingCard.activeTaskId === task.id && livingCard.state !== 'IDLE';
  const cardLs: LivingCardState = isActiveCard ? livingCard.state : 'IDLE';
  const isSpotlightCard = isActiveCard && livingCard.spotlight;
  const isGentle =
    cardLs === 'GENTLE' ||
    (isActiveCard && livingCard.roastGentle) ||
    task.gentle_mode ||
    voiceSettings.packId === 'gentle_only';

  const { nowMs, tzOffsetMinutes } = useLiveClock();
  const pack = useMemo(() => getVoicePack(voiceSettings.packId), [voiceSettings.packId]);
  const dueInfo = useMemo(
    () => formatDueLabel(task.due_at, nowMs, tzOffsetMinutes, { compact: true }),
    [nowMs, task.due_at, tzOffsetMinutes],
  );
  const lateInfo = useMemo(
    () => formatLateLabel(task.due_at, nowMs),
    [nowMs, task.due_at],
  );

  // Neutral 'Due now' rule: coral #FF5A4E strictly at 1m late+ (lateInfo.isOverdue === true).
  // Idle zero-snooze cards also retain data-mood="calm" (cool white rim, zero coral glow).
  const isLateNeutral = !isGentle && !lateInfo.isOverdue;
  const isCalmIdle = !isGentle && (task.snooze_count === 0 || !lateInfo.isOverdue);
  const lateLabel = isGentle ? 'Gentle' : lateInfo.label;
  const snoozeLabel =
    !isGentle && task.snooze_count > 0 ? `${task.snooze_count}x snoozed` : null;

  const previewClipId = `roast-preview:${task.id}`;
  const isPreviewLoading = activeClipId === previewClipId && audioStatus === 'loading';
  const isPreviewPlaying = activeClipId === previewClipId && audioStatus === 'playing';
  const isPreviewActive = isPreviewLoading || isPreviewPlaying;

  const waveBtnRef = useRef<HTMLButtonElement | null>(null);
  const roastPointerStartRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    onHeightChange();
  }, [cardLs, isPreviewActive, livingCard.heard, livingCard.closerUI, onHeightChange]);

  // Drive live RMS waveform heights at 60fps without React re-renders
  useEffect(() => {
    if (cardLs !== 'LISTENING') {
      return;
    }
    return subscribeLiveRms((rms) => {
      const el = waveBtnRef.current;
      if (!el) {
        return;
      }
      const bars = el.querySelectorAll('i');
      if (rms > 0.008) {
        el.classList.remove('anim');
        bars.forEach((bar, idx) => {
          const shaped = Math.max(
            4,
            Math.min(20, Math.round(4 + rms * 105 * (0.62 + 0.5 * Math.sin(idx * 1.35)))),
          );
          (bar as HTMLElement).style.height = `${shaped}px`;
        });
      } else {
        el.classList.add('anim');
        bars.forEach((bar) => {
          (bar as HTMLElement).style.height = '';
        });
      }
    });
  }, [cardLs]);

  const roastCopy = useMemo(() => {
    if (isGentle) {
      return collapseRepeatedEllipses(pack.carouselReply('gentle').ui);
    }
    if (task.snooze_count === 0) {
      const dueMeta = task.due_at ? dueInfo.label : null;
      return collapseRepeatedEllipses(pack.calmPreview(task.title, dueMeta).ui);
    }
    const custom = carouselScripts[task.id];
    if (custom?.ui) {
      return collapseRepeatedEllipses(stripBulbulTags(custom.ui));
    }
    return collapseRepeatedEllipses(pack.roastPreview(task.title, task.roast_level).ui);
  }, [
    carouselScripts,
    dueInfo.label,
    isGentle,
    pack,
    task.due_at,
    task.id,
    task.roast_level,
    task.snooze_count,
    task.title,
  ]);

  const cardMood = useMemo(() => {
    if (cardLs === 'GENTLE' || isGentle) {
      return 'gentle';
    }
    if (cardLs === 'ARMING_MIC' || cardLs === 'LISTENING') {
      return 'listening';
    }
    if (cardLs === 'PROCESSING_REPLY') {
      return 'thinking';
    }
    if (
      cardLs === 'LOADING_ROAST' ||
      cardLs === 'AWAITING_AUDIO_UNLOCK' ||
      cardLs === 'SPEAKING_ROAST' ||
      cardLs === 'SPEAKING_CLOSER' ||
      (cardLs === 'IDLE' && isPreviewActive)
    ) {
      return 'speaking';
    }
    if (cardLs === 'IDLE' && isCalmIdle) {
      return 'calm';
    }
    return 'roast';
  }, [cardLs, isCalmIdle, isGentle, isPreviewActive]);

  const stageKey =
    cardLs === 'IDLE' ? (isPreviewActive ? 'IDLE_SPEAKING' : 'IDLE_ROAST') : cardLs;

  const handleIdleDone = () => {
    onBeginExit(task.id, async () => {
      await escapeLivingCard(task.id, 'done');
    });
  };

  const handleSilentEscape = (kind: 'done' | 'tomorrow' | 'close') => {
    void escapeLivingCard(task.id, kind);
  };

  const handleRoastPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    roastPointerStartRef.current = { x: e.clientX, y: e.clientY };
  };

  const handleRoastTap = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (shouldIgnoreTap?.()) {
      return;
    }
    const start = roastPointerStartRef.current;
    roastPointerStartRef.current = null;
    if (
      e.detail !== 0 &&
      start &&
      (Math.abs(e.clientX - start.x) > 8 || Math.abs(e.clientY - start.y) > 8)
    ) {
      return;
    }
    void playCardRoastAudio(task);
  };

  const isVoiceTurnActive = cardLs !== 'IDLE';

  const renderMiddleStage = () => {
    // 1. IDLE at rest -> Italic roast copy (tap to play/stop Bulbul audio)
    if (cardLs === 'IDLE' && !isPreviewActive) {
      return (
        <button
          type="button"
          className={`lc-roast-btn${isGentle ? ' gentle' : ''}`}
          aria-label={`Play spoken reminder for ${task.title}`}
          onPointerDown={handleRoastPointerDown}
          onPointerCancel={() => {
            roastPointerStartRef.current = null;
          }}
          onClick={handleRoastTap}
        >
          {roastCopy}
        </button>
      );
    }

    // 2. LOADING_ROAST, tap-to-play preview, OR SPEAKING_ROAST -> Voice bar ONLY (roast text unmounted)
    if (
      cardLs === 'LOADING_ROAST' ||
      (cardLs === 'IDLE' && isPreviewActive) ||
      cardLs === 'SPEAKING_ROAST'
    ) {
      const isLoadingStage = cardLs === 'LOADING_ROAST' || isPreviewLoading;
      const handleStop = () => {
        if (cardLs === 'LOADING_ROAST' || cardLs === 'SPEAKING_ROAST') {
          handleSilentEscape('close');
        } else {
          void playCardRoastAudio(task);
        }
      };
      return (
        <button
          type="button"
          className="lc-voice-inline speaking"
          aria-label={
            isLoadingStage
              ? 'Loading voice — tap to cancel'
              : 'Speaking reminder audio — tap to stop'
          }
          onClick={handleStop}
        >
          <span className="lc-mint-bars animate" aria-hidden="true">
            {WAVE_5.map((i) => (
              <i key={i} />
            ))}
          </span>
          <span className="lc-voice-label">
            {isLoadingStage
              ? 'Loading voice…'
              : 'Speaking… · tap to stop'}
          </span>
        </button>
      );
    }

    // 3. AWAITING_AUDIO_UNLOCK (iOS Safari autoplay unlock — crisp mint bar in Row 2)
    if (cardLs === 'AWAITING_AUDIO_UNLOCK') {
      return (
        <button
          type="button"
          className={`lc-unlock-inline${isGentle ? ' gentle' : ''}`}
          onClick={() => void unlockLivingCardAudio()}
          data-testid="btn-audio-unlock"
        >
          <svg
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="currentColor"
            aria-hidden="true"
          >
            <path d="M7 5v14l12-7z" />
          </svg>
          <span>
            {isGentle ? 'Tap to hear check-in' : 'Tap to hear'}
          </span>
        </button>
      );
    }

    // 4. ARMING_MIC / LISTENING -> Live mint RMS waveform (roast text unmounted)
    if (cardLs === 'ARMING_MIC' || cardLs === 'LISTENING') {
      return (
        <div className="lc-voice-inline listening">
          {cardLs === 'LISTENING' ? (
            <button
              ref={waveBtnRef}
              type="button"
              className="lc-rms-bars anim"
              aria-label="Listening — tap wave to send"
              onClick={() => tapWaveformToSend()}
              data-testid="lc-wave-tap"
            >
              {WAVE_11.map((i) => (
                <i key={i} />
              ))}
            </button>
          ) : (
            <span className="lc-rms-bars anim" aria-hidden="true">
              {WAVE_11.map((i) => (
                <i key={i} />
              ))}
            </span>
          )}
          <span className="lc-voice-label mint">
            {cardLs === 'ARMING_MIC'
              ? 'Arming mic…'
              : livingCard.heard
                ? livingCard.heard
                : 'Listening… tap wave to send'}
          </span>
        </div>
      );
    }

    // 5. PROCESSING_REPLY (Thinking) -> Sand pulse + captured transcript (roast text unmounted)
    if (cardLs === 'PROCESSING_REPLY') {
      return (
        <div className="lc-voice-inline thinking">
          <span className="lc-thinking-dot" aria-hidden="true" />
          <span className="lc-voice-copy">
            <span className="lc-voice-label sand">Thinking…</span>
            {livingCard.heard ? (
              <span className="lc-voice-heard">&ldquo;{livingCard.heard}&rdquo;</span>
            ) : null}
          </span>
        </div>
      );
    }

    // 6. SPEAKING_CLOSER / CONFIRMED -> Short verdict + closerUI
    if (cardLs === 'SPEAKING_CLOSER' || cardLs === 'CONFIRMED') {
      return (
        <div className="lc-voice-confirm">
          <div className="lc-confirm-top">
            {cardLs === 'SPEAKING_CLOSER' ? (
              <span className="lc-mint-bars animate" aria-hidden="true">
                {WAVE_5.map((i) => (
                  <i key={i} />
                ))}
              </span>
            ) : null}
            <span className="lc-confirm-verdict">
              {livingCard.verdictLabel || '✓ Updated'}
            </span>
          </div>
          {livingCard.closerUI ? (
            <p className="lc-confirm-closer">
              {collapseRepeatedEllipses(livingCard.closerUI)}
            </p>
          ) : null}
        </div>
      );
    }

    // 7. GENTLE (Warm sand check-in — calm, zero coral, zero tags)
    if (cardLs === 'GENTLE') {
      return (
        <div className="lc-gentle-stage">
          <p className="lc-gentle-copy">
            {collapseRepeatedEllipses(
              livingCard.closerUI ||
                'No rush tonight. Leave it for now and take a breather.',
            )}
          </p>
        </div>
      );
    }

    // 8. MUTED_FALLBACK
    return (
      <div className="lc-voice-inline fallback">
        <span className="lc-voice-label">Mic paused · tap Reply to try again</span>
      </div>
    );
  };

  const renderBottomRow = () => {
    if (cardLs === 'GENTLE') {
      return (
        <div className="lc-actions">
          <div className="lc-actions-l">
            <button
              type="button"
              className="lc-done-btn"
              onClick={() => handleSilentEscape('tomorrow')}
            >
              Move to tomorrow
            </button>
            <button
              type="button"
              className="lc-reply-btn"
              onClick={() => handleSilentEscape('close')}
            >
              Close
            </button>
          </div>
        </div>
      );
    }

    return (
      <div className="lc-actions">
        <div className="lc-actions-l">
          <button
            type="button"
            className="lc-done-btn"
            onClick={() =>
              cardLs === 'IDLE' ? handleIdleDone() : handleSilentEscape('done')
            }
          >
            <svg
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.6"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M5 12.5l4.5 4.5L19 7.5" />
            </svg>
            Done
          </button>

          {cardLs === 'IDLE' || cardLs === 'MUTED_FALLBACK' ? (
            <button
              type="button"
              className="lc-reply-btn"
              onClick={() => {
                unlockAudioForGesture();
                if (cardLs === 'MUTED_FALLBACK') {
                  retryLivingCardMic(task.id);
                } else {
                  void launchLivingCard(task.id, { spotlight: false });
                }
              }}
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <rect x="9" y="3" width="6" height="11" rx="3" />
                <path d="M5 10a7 7 0 0 0 14 0M12 17v4" />
              </svg>
              Reply
            </button>
          ) : cardLs === 'LISTENING' ? (
            <button
              type="button"
              className="lc-reply-btn is-listening"
              onClick={() => tapWaveformToSend()}
            >
              Send
            </button>
          ) : (
            <button
              type="button"
              className="lc-reply-btn"
              onClick={() => handleSilentEscape('close')}
            >
              {cardLs === 'SPEAKING_ROAST' || cardLs === 'SPEAKING_CLOSER'
                ? 'Stop'
                : 'Cancel'}
            </button>
          )}
        </div>

        {totalCards > 1 ? (
          <button
            type="button"
            className={`lc-pager${isVoiceTurnActive ? ' disabled' : ''}`}
            disabled={isVoiceTurnActive}
            aria-label={`Next card (${cardIndex + 1} of ${totalCards})`}
            onClick={onAdvanceNext}
          >
            {cardIndex + 1}/{totalCards} &rarr;
          </button>
        ) : null}
      </div>
    );
  };

  return (
    <article
      className={`lcard${isSpotlightCard ? ' spotlight-card' : ''}${
        isGentle ? ' gentle' : ''
      }${isCalmIdle ? ' calm' : ''}${isExiting ? ' out collapse' : ''}`}
      data-card={task.id}
      data-ls={cardLs}
      data-mood={cardMood}
    >
      {/* Row 1 — Always Pinned: Title, Snooze Count & Right-Aligned Lateness */}
      <div className="lc-head">
        <div className="lc-title-col">
          <h3 className="lc-title">{task.title}</h3>
          {snoozeLabel ? <div className="lc-snooze">{snoozeLabel}</div> : null}
        </div>
        <span
          className={`lc-late${
            isGentle ? ' gentle' : isLateNeutral ? ' neutral' : ''
          }`}
        >
          {lateLabel}
        </span>
      </div>

      {/* Row 2 — Shared Middle Stage (Roast at Rest ↔ Active Voice Stage) */}
      <div className="lc-stage">
        <div key={stageKey} className="lc-stage-inner">
          {renderMiddleStage()}
        </div>
      </div>

      {/* Row 3 — Bottom Actions & Pager */}
      {renderBottomRow()}
    </article>
  );
}
