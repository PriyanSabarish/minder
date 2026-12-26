import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { speakClip } from '../../adapters/ttsController';
import {
  isVoiceRecordingSupported,
  voiceRecorder,
  type RecordedAudioResult,
} from '../../adapters/voiceRecorder';
import { ApiError, apiClient } from '../../core/apiClient';
import { parseIsoTimestamp } from '../../core/ordering';
import { useRoastStore } from '../../core/store';
import {
  SUPPORT_LINE,
  type CarouselState,
  type ExcuseBucket,
  type TaskRecord,
  type ToneMode,
} from '../../core/types';
import { getVoicePack, selectScriptText } from '../../core/voicePacks';

interface CarouselCardProps {
  task: TaskRecord;
  isExiting: boolean;
  onBeginExit: (taskId: string, onAfterAnimation: () => Promise<void>) => void;
  onHeightChange: () => void;
}

const DEFAULT_FALLBACK_STEP =
  'Open the document or app and do just the first sixty seconds.';

function formatDueMeta(dueAt: string | null): string | null {
  const ts = parseIsoTimestamp(dueAt);
  if (ts === null) {
    return null;
  }
  const date = new Date(ts);
  const now = new Date();
  const isToday =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  const timeStr = date
    .toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
    .toLowerCase();

  if (isToday) {
    return timeStr;
  }
  const dayStr = date.toLocaleDateString('en-GB', { weekday: 'short' });
  return `${dayStr} ${timeStr}`;
}

function computeOverdueDays(dueAt: string | null): number {
  const ts = parseIsoTimestamp(dueAt);
  if (ts === null) {
    return 0;
  }
  const diffMs = Date.now() - ts;
  if (diffMs <= 0) {
    return 0;
  }
  return Math.max(1, Math.floor(diffMs / (24 * 60 * 60 * 1000)));
}

function buildTomorrowIso(): string {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  d.setHours(9, 0, 0, 0);
  return d.toISOString();
}

function buildTonight10PmIso(): string {
  const d = new Date();
  const tonight = new Date(d);
  tonight.setHours(22, 0, 0, 0);
  if (tonight.getTime() <= d.getTime() + 30 * 60 * 1000) {
    return new Date(d.getTime() + 2 * 60 * 60 * 1000).toISOString();
  }
  return tonight.toISOString();
}

function buildOffsetHoursIso(hours: number): string {
  return new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
}

function getCardTone(state: CarouselState, gentleMode: boolean): ToneMode {
  if (gentleMode || state === 'gentle') {
    return 'gentle';
  }
  if (state === 'busy' || state === 'much') {
    return 'calm';
  }
  return 'roast';
}

export function CarouselCard({
  task,
  isExiting,
  onBeginExit,
  onHeightChange,
}: CarouselCardProps) {
  const carouselStates = useRoastStore((s) => s.carouselStates);
  const excuseDrafts = useRoastStore((s) => s.excuseDrafts);
  const carouselScripts = useRoastStore((s) => s.carouselScripts);
  const voiceSettings = useRoastStore((s) => s.voiceSettings);
  const audioStatus = useRoastStore((s) => s.audioStatus);
  const activeClipId = useRoastStore((s) => s.activeClipId);

  const setCarouselState = useRoastStore((s) => s.setCarouselState);
  const setExcuseDraft = useRoastStore((s) => s.setExcuseDraft);
  const setCarouselScript = useRoastStore((s) => s.setCarouselScript);
  const evaluateTaskExcuse = useRoastStore((s) => s.evaluateTaskExcuse);
  const updateTask = useRoastStore((s) => s.updateTask);
  const toggleTaskDone = useRoastStore((s) => s.toggleTaskDone);
  const recordOutcome = useRoastStore((s) => s.recordOutcome);
  const setToast = useRoastStore((s) => s.setToast);

  const cardState: CarouselState =
    carouselStates[task.id] ?? (task.gentle_mode ? 'gentle' : task.carousel_state ?? 'ask');
  const isGentle = cardState === 'gentle' || task.gentle_mode;
  const draft = excuseDrafts[task.id] ?? '';

  const [submittingExcuse, setSubmittingExcuse] = useState(false);
  const [recordingMic, setRecordingMic] = useState(false);
  const [stepLoading, setStepLoading] = useState(false);
  const [localStep, setLocalStep] = useState<string | null>(task.smallest_step);
  const stepRequestedRef = useRef(false);

  useEffect(() => {
    if (task.smallest_step) {
      setLocalStep(task.smallest_step);
    }
  }, [task.smallest_step]);

  useEffect(() => {
    onHeightChange();
  }, [cardState, onHeightChange]);

  // Fetch 60-second smallest step from Sarvam 105B when entering `much` state
  useEffect(() => {
    if (cardState !== 'much' || localStep || stepRequestedRef.current) {
      return;
    }
    stepRequestedRef.current = true;
    setStepLoading(true);
    const pack = getVoicePack(voiceSettings.packId);
    void apiClient
      .generateStep({
        task: task.title,
        voice_pack: voiceSettings.packId,
        language_code: pack.languageCode,
        native_script: voiceSettings.nativeScript,
      })
      .then((res) => {
        setLocalStep(res.smallest_step);
        setCarouselScript(task.id, res.spoken_script);
        void updateTask(task.id, { smallest_step: res.smallest_step }).catch(() => {});
      })
      .catch(() => {
        setLocalStep(DEFAULT_FALLBACK_STEP);
      })
      .finally(() => {
        setStepLoading(false);
      });
  }, [
    cardState,
    localStep,
    setCarouselScript,
    task.id,
    task.title,
    updateTask,
    voiceSettings.nativeScript,
    voiceSettings.packId,
  ]);

  const pack = useMemo(() => getVoicePack(voiceSettings.packId), [voiceSettings.packId]);
  const overdueDays = useMemo(() => computeOverdueDays(task.due_at), [task.due_at]);
  const dueMeta = useMemo(() => formatDueMeta(task.due_at), [task.due_at]);

  const eyebrow = useMemo(() => {
    switch (cardState) {
      case 'later':
        return 'You said · Later';
      case 'much':
        return 'You said · Too much';
      case 'busy':
        return 'You said · Busy';
      case 'gentle':
        return 'Gentle mode';
      default:
        if (task.gentle_mode) {
          return 'Gentle mode';
        }
        if (task.snooze_count >= 3) {
          return `Dodged · ${task.snooze_count} snoozes`;
        }
        if (overdueDays > 0) {
          return `Overdue · ${overdueDays}d`;
        }
        return `Dodged · ${task.snooze_count} snoozes`;
    }
  }, [cardState, overdueDays, task.gentle_mode, task.snooze_count]);

  const badgeValue = useMemo(() => {
    if (task.snooze_count >= 3) {
      return `${task.snooze_count}×`;
    }
    if (overdueDays > 0) {
      return `${overdueDays}D`;
    }
    return task.snooze_count > 0 ? `${task.snooze_count}×` : '';
  }, [overdueDays, task.snooze_count]);

  const cardCopy = useMemo<{ headline: ReactNode; tts: string }>(() => {
    const native = voiceSettings.nativeScript;

    if (cardState === 'later') {
      const reply = pack.carouselReply('later');
      return {
        headline: (
          <>
            <em>Later.</em> {reply.ui.replace(/^Later\.\s*/i, '')}
          </>
        ),
        tts: selectScriptText(reply, native),
      };
    }

    if (cardState === 'much') {
      const reply = pack.carouselReply('much');
      const customSpoken = carouselScripts[task.id];
      const stepSuffix = localStep ? ` ${localStep}` : '';
      return {
        headline: (
          <>
            {reply.ui.replace(/\s*Shrink it\.$/i, '')} <em>Shrink it.</em>
          </>
        ),
        tts: customSpoken || `${selectScriptText(reply, native)}${stepSuffix}`,
      };
    }

    if (cardState === 'busy') {
      const reply = pack.carouselReply('busy');
      return {
        headline: reply.ui,
        tts: selectScriptText(reply, native),
      };
    }

    if (cardState === 'gentle' || task.gentle_mode) {
      const reply = pack.carouselReply('gentle');
      return {
        headline: reply.ui,
        tts: selectScriptText(reply, native),
      };
    }

    const preview = pack.roastPreview(task.title, task.roast_level);
    const customSpoken = carouselScripts[task.id];

    if (task.snooze_count >= 3) {
      return {
        headline: (
          <>
            <em>{task.snooze_count} snoozes.</em> Bold strategy, let&rsquo;s see.
          </>
        ),
        tts: customSpoken || selectScriptText(preview, native),
      };
    }

    if (overdueDays > 0) {
      return {
        headline: (
          <>
            <em>
              {overdueDays === 1 ? 'One day late.' : `${overdueDays} days late.`}
            </em>{' '}
            Just get it off your plate.
          </>
        ),
        tts: customSpoken || selectScriptText(preview, native),
      };
    }

    return {
      headline: preview.ui,
      tts: customSpoken || selectScriptText(preview, native),
    };
  }, [
    cardState,
    carouselScripts,
    localStep,
    overdueDays,
    pack,
    task.gentle_mode,
    task.id,
    task.roast_level,
    task.snooze_count,
    task.title,
    voiceSettings.nativeScript,
  ]);

  const clipId = `card:${task.id}`;
  const isThisClip = activeClipId === clipId;
  const isAudioLoading = isThisClip && audioStatus === 'loading';
  const isAudioPlaying = isThisClip && audioStatus === 'playing';

  const speakForState = useCallback(
    (state: CarouselState, overrideText?: string, forceGentle?: boolean) => {
      const gentle = Boolean(forceGentle || state === 'gentle' || task.gentle_mode);
      const tone = getCardTone(state, gentle);
      let textToSpeak = overrideText;
      if (!textToSpeak) {
        if (state === 'later' || state === 'much' || state === 'busy' || state === 'gentle') {
          textToSpeak = selectScriptText(
            pack.carouselReply(state),
            voiceSettings.nativeScript,
          );
        } else {
          textToSpeak = cardCopy.tts;
        }
      }
      void speakClip({
        clipId,
        text: textToSpeak,
        toneMode: tone,
      });
    },
    [cardCopy.tts, clipId, pack, task.gentle_mode, voiceSettings.nativeScript],
  );

  const handleQuickChip = async (bucket: ExcuseBucket) => {
    if (submittingExcuse) {
      return;
    }
    setSubmittingExcuse(true);

    const targetState: CarouselState =
      bucket === 'not_okay'
        ? 'gentle'
        : bucket === 'too_much'
          ? 'much'
          : bucket === 'busy'
            ? 'busy'
            : 'later';

    const isGentleRoute = targetState === 'gentle';
    setCarouselState(task.id, targetState);

    try {
      let stepSpoken: string | undefined;
      if (targetState === 'much') {
        stepRequestedRef.current = true;
        setStepLoading(true);
        try {
          const stepRes = await apiClient.generateStep({
            task: task.title,
            excuse: 'This feels too much to tackle right now.',
            voice_pack: voiceSettings.packId,
            language_code: pack.languageCode,
            native_script: voiceSettings.nativeScript,
          });
          setLocalStep(stepRes.smallest_step);
          setCarouselScript(task.id, stepRes.spoken_script);
          stepSpoken = stepRes.spoken_script;
          await updateTask(task.id, {
            carousel_state: 'much',
            smallest_step: stepRes.smallest_step,
          });
        } catch {
          setLocalStep(DEFAULT_FALLBACK_STEP);
          await updateTask(task.id, { carousel_state: 'much' }).catch(() => {});
        } finally {
          setStepLoading(false);
        }
      } else {
        await updateTask(task.id, {
          carousel_state: targetState,
          ...(isGentleRoute ? { gentle_mode: true } : {}),
        }).catch(() => {});
      }

      await recordOutcome({
        task_id: task.id,
        event_type: 'excuse_reply',
        excuse_text: `Chip: ${bucket}`,
        excuse_bucket: bucket,
        action_taken: `chip_${targetState}`,
        distress_score: isGentleRoute ? 1.0 : 0.0,
        gentle_mode: isGentleRoute,
        roast_level: isGentleRoute ? 0 : targetState === 'later' ? 2 : 1,
      });

      if (isGentleRoute) {
        await recordOutcome({
          task_id: task.id,
          event_type: 'gentle_pivot',
          excuse_text: 'Chip: not_okay',
          excuse_bucket: 'not_okay',
          action_taken: 'forced_gentle_mode',
          distress_score: 1.0,
          gentle_mode: true,
          roast_level: 0,
        });
      }

      speakForState(targetState, stepSpoken, isGentleRoute);
    } finally {
      setSubmittingExcuse(false);
    }
  };

  const handleSubmitFreeExcuse = useCallback(
    async (rawText: string) => {
      const trimmed = rawText.trim();
      if (!trimmed) {
        setToast('Tell Prism why first.');
        return;
      }
      if (submittingExcuse) {
        return;
      }
      setSubmittingExcuse(true);
      try {
        const result = await evaluateTaskExcuse(task.id, trimmed);
        const latestState = useRoastStore.getState();
        const spokenOverride = latestState.carouselScripts[task.id];
        if (result.gentle_mode) {
          setToast('Gentle mode enabled. No roasting.');
        }
        speakForState(result.routed_state, spokenOverride, result.gentle_mode);
      } catch (err) {
        if (err instanceof ApiError) {
          const retryNote =
            err.retryAfterSeconds !== undefined
              ? ` Retry in ${err.retryAfterSeconds}s.`
              : '';
          setToast(`Prism error: ${err.message}${retryNote}`);
        } else {
          setToast('Could not reach Sarvam Prism.');
        }
      } finally {
        setSubmittingExcuse(false);
      }
    },
    [evaluateTaskExcuse, setToast, speakForState, submittingExcuse, task.id],
  );

  const transcribeAndRoute = useCallback(
    async (recorded: RecordedAudioResult) => {
      setRecordingMic(false);
      setSubmittingExcuse(true);
      setToast(
        recorded.autoStopped
          ? '30s cap reached — transcribing via Saaras…'
          : 'Transcribing via Saaras v4…',
      );
      try {
        const stt = await apiClient.transcribeAudio(recorded.blob, {
          filename: recorded.filename,
          mode: 'codemix',
          include_task_keyterms: true,
        });
        const transcript = stt.transcript.trim();
        if (!transcript) {
          setToast('Did not catch any speech. Try again.');
          setSubmittingExcuse(false);
          return;
        }
        setExcuseDraft(task.id, transcript);
        setSubmittingExcuse(false);
        await handleSubmitFreeExcuse(transcript);
      } catch (err) {
        setSubmittingExcuse(false);
        if (err instanceof ApiError) {
          setToast(`Saaras STT error: ${err.message}`);
        } else {
          setToast('Voice transcription failed.');
        }
      }
    },
    [handleSubmitFreeExcuse, setExcuseDraft, setToast, task.id],
  );

  const handleMicToggle = async () => {
    if (recordingMic) {
      try {
        const result = await voiceRecorder.stop();
        await transcribeAndRoute(result);
      } catch {
        setRecordingMic(false);
      }
      return;
    }

    if (!isVoiceRecordingSupported()) {
      setToast('Microphone requires HTTPS and MediaRecorder support.');
      return;
    }

    try {
      setRecordingMic(true);
      setToast('Listening via Saaras v4 (max 30s)…');
      await voiceRecorder.start({
        onAutoStop: (result) => {
          void transcribeAndRoute(result);
        },
      });
    } catch (err) {
      setRecordingMic(false);
      setToast(err instanceof Error ? err.message : 'Microphone unavailable.');
    }
  };

  // Terminal card actions persisted to backend (/api/tasks & /api/outcomes)
  const handleMarkDone = () => {
    onBeginExit(task.id, async () => {
      await toggleTaskDone(task.id);
      setToast('Marked done.');
    });
  };

  const handleFineOneHour = async () => {
    try {
      await updateTask(task.id, {
        due_at: buildOffsetHoursIso(1),
        carousel_state: 'ask',
      });
      await recordOutcome({
        task_id: task.id,
        event_type: 'reschedule',
        excuse_bucket: 'later',
        action_taken: 'fine_1_hour',
        gentle_mode: task.gentle_mode,
        roast_level: task.gentle_mode ? 0 : 2,
      });
      setCarouselState(task.id, 'ask');
      setToast('Asking again in 1 hour.');
    } catch {
      setToast('Could not update reminder.');
    }
  };

  const handleDidThatStep = async () => {
    try {
      await recordOutcome({
        task_id: task.id,
        event_type: 'step_done',
        excuse_bucket: 'too_much',
        action_taken: 'did_smallest_step',
        gentle_mode: task.gentle_mode,
        roast_level: 0,
      });
      await updateTask(task.id, { carousel_state: 'ask' });
      setCarouselState(task.id, 'ask');
      setToast('First step logged.');
    } catch {
      setToast('Could not log step.');
    }
  };

  const handleMoveToTomorrow = (bucket: ExcuseBucket) => {
    onBeginExit(task.id, async () => {
      await updateTask(task.id, {
        due_at: buildTomorrowIso(),
        snooze_count: 0,
        carousel_state: task.gentle_mode ? 'gentle' : 'ask',
      });
      await recordOutcome({
        task_id: task.id,
        event_type: 'reschedule',
        excuse_bucket: bucket,
        action_taken: 'moved_to_tomorrow',
        gentle_mode: isGentle,
        roast_level: 0,
      });
      setToast(isGentle ? 'Moved to tomorrow. Rest tonight.' : 'Moved to tomorrow.');
    });
  };

  const handleTonight10Pm = () => {
    onBeginExit(task.id, async () => {
      await updateTask(task.id, {
        due_at: buildTonight10PmIso(),
        snooze_count: 0,
        carousel_state: 'ask',
      });
      await recordOutcome({
        task_id: task.id,
        event_type: 'reschedule',
        excuse_bucket: 'busy',
        action_taken: 'tonight_10pm',
        gentle_mode: task.gentle_mode,
        roast_level: 0,
      });
      setToast('Moved to tonight, 10 pm.');
    });
  };

  const handlePickLater = () => {
    onBeginExit(task.id, async () => {
      await updateTask(task.id, {
        due_at: buildOffsetHoursIso(3),
        snooze_count: 0,
        carousel_state: 'ask',
      });
      await recordOutcome({
        task_id: task.id,
        event_type: 'reschedule',
        excuse_bucket: 'busy',
        action_taken: 'pick_3h',
        gentle_mode: task.gentle_mode,
        roast_level: 0,
      });
      setToast('Rescheduled for 3 hours from now.');
    });
  };

  const handlePauseTonight = () => {
    onBeginExit(task.id, async () => {
      await updateTask(task.id, {
        status: 'paused',
        gentle_mode: true,
        carousel_state: 'gentle',
      });
      await recordOutcome({
        task_id: task.id,
        event_type: 'pause',
        excuse_bucket: 'not_okay',
        action_taken: 'paused_tonight',
        gentle_mode: true,
        roast_level: 0,
      });
      setToast('Paused until morning.');
    });
  };

  const showCloseButton = cardState !== 'ask';

  return (
    <article
      className={`card k-${cardState}${isGentle ? ' gentle' : ''}${
        isExiting ? ' out collapse' : ''
      }`}
      data-card={task.id}
      data-state={cardState}
    >
      <div>
        <div className="ehd">
          <div className="clabel">
            <i aria-hidden="true" />
            <p>{eyebrow}</p>
          </div>
          <div className="ehd-r">
            {cardState === 'ask' && badgeValue ? (
              <span className="doto ebig">{badgeValue}</span>
            ) : null}
            <button
              type="button"
              className={`cplay${isAudioLoading ? ' loading' : ''}${
                isAudioPlaying ? ' playing' : ''
              }`}
              title="Speak via bulbul:v4-pro"
              aria-label={`Play voice line for ${task.title}`}
              onClick={() => speakForState(cardState, cardCopy.tts, isGentle)}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M7 5v14l12-7z" />
              </svg>
            </button>
            {showCloseButton ? (
              <button
                type="button"
                className="ex-inline"
                aria-label="Back to reminder card"
                onClick={() => setCarouselState(task.id, 'ask')}
              >
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  aria-hidden="true"
                >
                  <path d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
            ) : null}
          </div>
        </div>
        <h3>{cardCopy.headline}</h3>
      </div>

      <div className="eslot">
        {cardState === 'ask' ? (
          <>
            <div className="ediv" />
            <div className="etr">
              <b>{task.title}</b>
              <span>
                {task.group_name}
                {dueMeta ? ` · ${dueMeta}` : ''}
              </span>
            </div>
            <div className="etray bar">
              <button type="button" className="ecell" onClick={handleMarkDone}>
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="#F2F2F2"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  style={{ marginRight: 7 }}
                  aria-hidden="true"
                >
                  <circle cx="12" cy="12" r="9" />
                  <path d="M8 12.5l3 3 5-6" />
                </svg>
                Done
              </button>
              <button
                type="button"
                className="ecell"
                onClick={() => setCarouselState(task.id, 'why')}
              >
                Why? &#8250;
              </button>
            </div>
          </>
        ) : null}

        {cardState === 'why' ? (
          <>
            <div className="etray g2">
              <button
                type="button"
                className="ecell"
                disabled={submittingExcuse}
                onClick={() => void handleQuickChip('not_okay')}
              >
                Not okay
              </button>
              <button
                type="button"
                className="ecell"
                disabled={submittingExcuse}
                onClick={() => void handleQuickChip('later')}
              >
                Later
              </button>
              <button
                type="button"
                className="ecell"
                disabled={submittingExcuse}
                onClick={() => void handleQuickChip('too_much')}
              >
                Too much
              </button>
              <button
                type="button"
                className="ecell"
                disabled={submittingExcuse}
                onClick={() => void handleQuickChip('busy')}
              >
                Busy
              </button>
            </div>
            <div className="exc-bar">
              <input
                type="text"
                value={draft}
                disabled={submittingExcuse}
                placeholder={
                  submittingExcuse ? 'Routing via Sarvam Prism…' : 'Or tell Prism why...'
                }
                aria-label="Tell Prism why you are avoiding this reminder"
                onChange={(e) => setExcuseDraft(task.id, e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleSubmitFreeExcuse(draft);
                  }
                }}
              />
              <button
                type="button"
                className={`exc-btn${recordingMic ? ' rec' : ''}`}
                title={recordingMic ? 'Stop recording' : 'Speak excuse (Saaras v4)'}
                aria-label={recordingMic ? 'Stop voice recording' : 'Speak excuse'}
                disabled={submittingExcuse && !recordingMic}
                onClick={() => void handleMicToggle()}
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
              </button>
              <button
                type="button"
                className="exc-btn"
                title="Route via Sarvam Prism"
                aria-label="Send excuse to Prism"
                disabled={submittingExcuse || !draft.trim()}
                onClick={() => void handleSubmitFreeExcuse(draft)}
              >
                <svg
                  width="13"
                  height="13"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M5 12h14M13 6l6 6-6 6" />
                </svg>
              </button>
            </div>
          </>
        ) : null}

        {cardState === 'later' ? (
          <div className="etray bar">
            <button
              type="button"
              className="ecell"
              onClick={() => void handleFineOneHour()}
            >
              Fine, 1 hour
            </button>
            <button type="button" className="ecell" onClick={handleMarkDone}>
              Do it now
            </button>
          </div>
        ) : null}

        {cardState === 'much' ? (
          <>
            <div className="estep">
              <span className="esl">Smallest step &middot; Sarvam 105B</span>
              <p title={localStep ?? DEFAULT_FALLBACK_STEP}>
                {stepLoading
                  ? 'Shrinking this into a 60-second step…'
                  : localStep || DEFAULT_FALLBACK_STEP}
              </p>
            </div>
            <div className="etray bar">
              <button
                type="button"
                className="ecell"
                onClick={() => void handleDidThatStep()}
              >
                Did that step
              </button>
              <button
                type="button"
                className="ecell"
                onClick={() => handleMoveToTomorrow('too_much')}
              >
                Move to tomorrow
              </button>
            </div>
          </>
        ) : null}

        {cardState === 'busy' ? (
          <div className="etray bar s3">
            <button type="button" className="ecell" onClick={handleTonight10Pm}>
              Tonight 10 pm
            </button>
            <button
              type="button"
              className="ecell"
              onClick={() => handleMoveToTomorrow('busy')}
            >
              Tomorrow
            </button>
            <button type="button" className="ecell" onClick={handlePickLater}>
              Pick…
            </button>
          </div>
        ) : null}

        {cardState === 'gentle' ? (
          <>
            <div className="etray bar">
              <button
                type="button"
                className="ecell"
                onClick={() => handleMoveToTomorrow('not_okay')}
              >
                Move to tomorrow
              </button>
              <button
                type="button"
                className="ecell"
                onClick={handlePauseTonight}
              >
                Pause tonight
              </button>
            </div>
            <p className="efoot">{SUPPORT_LINE}</p>
          </>
        ) : null}
      </div>
    </article>
  );
}
