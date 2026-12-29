import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { speakClip } from '../../adapters/ttsController';
import { getNowLocalIso, useLiveClock } from '../../adapters/useLiveClock';
import {
  isVoiceRecordingSupported,
  voiceRecorder,
  type RecordedAudioResult,
} from '../../adapters/voiceRecorder';
import { ApiError, apiClient } from '../../core/apiClient';
import { parseIsoTimestamp } from '../../core/ordering';
import { useRoastStore } from '../../core/store';
import { stripBulbulTags } from '../../core/tagLinter';
import {
  addLocalDays,
  buildLocalIso,
  computeDefaultPickerTime,
  computeFirstNudgeTime,
  formatCalendarDateLabel,
  formatClock12String,
  formatDateInputValue,
  isSameLocalDate,
  localPartsToUtcMs,
  parseDateInputValue,
  utcMsToLocalParts,
  type LocalDateParts,
  type Meridiem,
} from '../../core/timeMapping';
import type {
  CarouselScriptPair,
  NumericRoastLevel,
  RoastLevelName,
  ToneMode,
} from '../../core/types';
import { getVoicePack, selectScriptText } from '../../core/voicePacks';
import { TimeWheelPicker } from './TimeWheelPicker';

type DayOption = 'today' | 'tomorrow' | 'custom' | 'none';

const NUDGE_OFFSETS: ReadonlyArray<{ label: string; shortLabel: string; minutes: number }> = [
  { label: '1 hour before', shortLabel: '1h before', minutes: 60 },
  { label: '30 min before', shortLabel: '30m before', minutes: 30 },
  { label: '15 min before', shortLabel: '15m before', minutes: 15 },
  { label: 'At time', shortLabel: 'At time', minutes: 0 },
];

function snapNudgeOffsetIndex(minutes: number): number {
  let bestIdx = 0;
  let bestDiff = Math.abs(NUDGE_OFFSETS[0].minutes - minutes);
  for (let i = 1; i < NUDGE_OFFSETS.length; i += 1) {
    const diff = Math.abs(NUDGE_OFFSETS[i].minutes - minutes);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIdx = i;
    }
  }
  return bestIdx;
}

const GROUPS = ['People & Admin', 'Chores', 'Assignments', 'Personal'] as const;

const ROAST_LEVELS: ReadonlyArray<{ id: RoastLevelName; label: string }> = [
  { id: 'gentle', label: 'Gentle' },
  { id: 'medium', label: 'Medium' },
  { id: 'brutal', label: 'Brutal' },
];

function hasMeaningfulTranscript(text: string): boolean {
  const matches = text.match(/[\p{L}\p{N}]/gu);
  return (matches?.length ?? 0) >= 2;
}

function resolveTargetDateParts(
  day: DayOption,
  customDate: LocalDateParts | null,
  todayParts: LocalDateParts,
): LocalDateParts | null {
  if (day === 'none') {
    return null;
  }
  if (day === 'today') {
    return todayParts;
  }
  if (day === 'tomorrow') {
    return addLocalDays(todayParts, 1);
  }
  if (day === 'custom' && customDate) {
    return customDate;
  }
  return todayParts;
}

export function AddSheet() {
  const addSheetOpen = useRoastStore((s) => s.addSheetOpen);
  const setAddSheetOpen = useRoastStore((s) => s.setAddSheetOpen);
  const voiceSettings = useRoastStore((s) => s.voiceSettings);
  const audioStatus = useRoastStore((s) => s.audioStatus);
  const activeClipId = useRoastStore((s) => s.activeClipId);
  const createTask = useRoastStore((s) => s.createTask);
  const setToast = useRoastStore((s) => s.setToast);

  const { nowMs, tzOffsetMinutes } = useLiveClock();

  const todayParts = useMemo<LocalDateParts>(() => {
    const local = utcMsToLocalParts(nowMs, tzOffsetMinutes);
    return { year: local.year, month: local.month, day: local.day };
  }, [nowMs, tzOffsetMinutes]);

  const initialDefault = useMemo(
    () => computeDefaultPickerTime(nowMs, tzOffsetMinutes),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const [title, setTitle] = useState('');
  const [day, setDay] = useState<DayOption>(() =>
    isSameLocalDate(initialDefault, todayParts) ? 'today' : 'tomorrow',
  );
  const [customDate, setCustomDate] = useState<LocalDateParts | null>(null);
  const [pickerTime, setPickerTime] = useState<{
    hour12: number;
    minute: number;
    period: Meridiem;
  }>({
    hour12: initialDefault.hour12,
    minute: initialDefault.minute,
    period: initialDefault.period,
  });
  const [nudgeIndex, setNudgeIndex] = useState(1); // 30 min before default
  const [groupName, setGroupName] = useState<string>('Assignments');
  const [important, setImportant] = useState<boolean>(true);
  const [roastLevel, setRoastLevel] = useState<RoastLevelName>(
    voiceSettings.defaultRoastLevel,
  );
  const [saving, setSaving] = useState(false);
  const [recording, setRecording] = useState(false);
  const [parsingVoice, setParsingVoice] = useState(false);
  const [voiceHint, setVoiceHint] = useState<string | null>(null);
  const [rawTranscript, setRawTranscript] = useState<string | null>(null);
  const [previewCache, setPreviewCache] = useState<
    Record<string, CarouselScriptPair>
  >({});
  const [loadingPreview, setLoadingPreview] = useState<{
    calm: boolean;
    roast: boolean;
  }>({ calm: false, roast: false });

  const bodyRef = useRef<HTMLDivElement | null>(null);
  const dateInputRef = useRef<HTMLInputElement | null>(null);
  const previewCacheRef = useRef<Record<string, CarouselScriptPair>>({});
  previewCacheRef.current = previewCache;

  const resetToLiveDefaultTime = useCallback(() => {
    const freshNowMs = Date.now();
    const freshLocal = utcMsToLocalParts(freshNowMs, tzOffsetMinutes);
    const freshToday: LocalDateParts = {
      year: freshLocal.year,
      month: freshLocal.month,
      day: freshLocal.day,
    };
    const def = computeDefaultPickerTime(freshNowMs, tzOffsetMinutes);
    setDay(isSameLocalDate(def, freshToday) ? 'today' : 'tomorrow');
    setCustomDate(null);
    setPickerTime({
      hour12: def.hour12,
      minute: def.minute,
      period: def.period,
    });
  }, [tzOffsetMinutes]);

  // Sync default roast level, fresh live time (+15m next 5-min mark), and scroll to top on open
  useEffect(() => {
    if (addSheetOpen) {
      setRoastLevel(voiceSettings.defaultRoastLevel);
      setVoiceHint(null);
      setRawTranscript(null);
      resetToLiveDefaultTime();
      if (bodyRef.current) {
        bodyRef.current.scrollTop = 0;
      }
    }
  }, [addSheetOpen, resetToLiveDefaultTime, voiceSettings.defaultRoastLevel]);

  const noTime = day === 'none';
  const targetDateParts = useMemo(
    () => resolveTargetDateParts(day, customDate, todayParts),
    [customDate, day, todayParts],
  );
  const targetDateTime = useMemo(
    () =>
      targetDateParts
        ? {
            ...targetDateParts,
            hour12: pickerTime.hour12,
            minute: pickerTime.minute,
            period: pickerTime.period,
            second: 0,
          }
        : null,
    [pickerTime.hour12, pickerTime.minute, pickerTime.period, targetDateParts],
  );

  const nudge = NUDGE_OFFSETS[nudgeIndex];
  const firstNudge = useMemo(
    () =>
      targetDateTime
        ? computeFirstNudgeTime(targetDateTime, nudge.minutes, tzOffsetMinutes)
        : null,
    [nudge.minutes, targetDateTime, tzOffsetMinutes],
  );

  const isSelectedTimePast = useMemo(() => {
    if (!targetDateTime || noTime) {
      return false;
    }
    return localPartsToUtcMs(targetDateTime, tzOffsetMinutes) < nowMs;
  }, [noTime, nowMs, targetDateTime, tzOffsetMinutes]);

  const dayText = targetDateParts ? formatCalendarDateLabel(targetDateParts) : 'No time set';
  const dateInputVal = formatDateInputValue(
    customDate ?? targetDateParts ?? addLocalDays(todayParts, 2),
  );
  const minDateInputVal = formatDateInputValue(todayParts);

  const pack = useMemo(() => getVoicePack(voiceSettings.packId), [voiceSettings.packId]);
  const previewTitle = title.trim() || 'Stats assignment';
  const previewTimeLabel = noTime
    ? null
    : formatClock12String(pickerTime.hour12, pickerTime.minute, pickerTime.period, {
        trimZeroMinutes: true,
        uppercasePeriod: true,
      });

  const calmVariant = useMemo(
    () => pack.calmPreview(previewTitle, previewTimeLabel),
    [pack, previewTimeLabel, previewTitle],
  );
  const roastVariant = useMemo(
    () => pack.roastPreview(previewTitle, roastLevel),
    [pack, previewTitle, roastLevel],
  );

  const calmScriptFallback = selectScriptText(calmVariant, voiceSettings.nativeScript);
  const roastScriptFallback = selectScriptText(roastVariant, voiceSettings.nativeScript);
  const isGentlePreview =
    roastLevel === 'gentle' || voiceSettings.packId === 'gentle_only';

  const trimmedTitle = title.trim();
  const calmToneMode: ToneMode =
    voiceSettings.packId === 'gentle_only' ? 'gentle' : 'calm';
  const roastToneMode: ToneMode = isGentlePreview ? 'gentle' : 'roast';

  const buildPreviewKey = useCallback(
    (
      taskTitle: string,
      lvl: RoastLevelName,
      tone: ToneMode,
    ): string =>
      `${taskTitle}|${voiceSettings.packId}|${voiceSettings.nativeScript}|${lvl}|${tone}`,
    [voiceSettings.nativeScript, voiceSettings.packId],
  );

  const cachedCalmPair = trimmedTitle
    ? previewCache[buildPreviewKey(trimmedTitle, roastLevel, calmToneMode)] ?? null
    : null;
  const cachedRoastPair = trimmedTitle
    ? previewCache[buildPreviewKey(trimmedTitle, roastLevel, roastToneMode)] ?? null
    : null;

  const isTanglishPack = voiceSettings.packId === 'tanglish_banter';
  const rawRoastTts = cachedRoastPair?.tts ?? roastScriptFallback;
  const roastScript = isGentlePreview ? stripBulbulTags(rawRoastTts) : rawRoastTts;
  const calmDisplayText = stripBulbulTags(
    cachedCalmPair?.ui ?? (isTanglishPack ? calmVariant.ui : calmScriptFallback),
  );
  const roastDisplayText = stripBulbulTags(
    cachedRoastPair?.ui ?? (isTanglishPack ? roastVariant.ui : roastScript),
  );
  const roastTagPillText = isTanglishPack ? roastDisplayText : roastScript;

  const fetchLivePreview = useCallback(
    async (
      taskTitle: string,
      lvl: RoastLevelName,
      slot: 'calm' | 'roast',
    ): Promise<CarouselScriptPair | null> => {
      const clean = taskTitle.trim();
      if (!clean) {
        return null;
      }
      const gentleSlot =
        slot === 'calm'
          ? voiceSettings.packId === 'gentle_only'
          : lvl === 'gentle' || voiceSettings.packId === 'gentle_only';
      const toneMode: ToneMode = gentleSlot
        ? 'gentle'
        : slot === 'calm'
          ? 'calm'
          : 'roast';
      const cacheKey = buildPreviewKey(clean, lvl, toneMode);
      const existing = previewCacheRef.current[cacheKey];
      if (existing) {
        return existing;
      }

      const numericLevel: NumericRoastLevel = gentleSlot
        ? 0
        : slot === 'calm'
          ? 1
          : lvl === 'brutal'
            ? 3
            : 2;

      setLoadingPreview((prev) => ({ ...prev, [slot]: true }));
      try {
        const res = await apiClient.generateRoast({
          task: clean,
          snooze_count: slot === 'calm' ? 1 : 3,
          tone_mode: toneMode,
          roast_level: numericLevel,
          voice_pack: voiceSettings.packId,
          language_code: pack.languageCode,
          native_script: voiceSettings.nativeScript,
          late_night: false,
        });
        const generatedTts = res.script.trim();
        if (!generatedTts) {
          return null;
        }
        const fallbackUi =
          slot === 'calm'
            ? pack.calmPreview(clean, previewTimeLabel).ui
            : pack.roastPreview(clean, lvl).ui;
        const generatedUi =
          (res.script_ui && res.script_ui.trim()) ||
          (voiceSettings.packId === 'tanglish_banter'
            ? fallbackUi
            : stripBulbulTags(generatedTts));
        const pair: CarouselScriptPair = { tts: generatedTts, ui: generatedUi };
        setPreviewCache((prev) => ({ ...prev, [cacheKey]: pair }));
        return pair;
      } catch {
        return null;
      } finally {
        setLoadingPreview((prev) => ({ ...prev, [slot]: false }));
      }
    },
    [
      buildPreviewKey,
      pack,
      previewTimeLabel,
      voiceSettings.nativeScript,
      voiceSettings.packId,
    ],
  );

  const handlePlayPreview = useCallback(
    async (slot: 'calm' | 'roast') => {
      const clipId = slot === 'calm' ? 'add-preview-calm' : 'add-preview-roast';
      const toneMode = slot === 'calm' ? calmToneMode : roastToneMode;
      const fallback = slot === 'calm' ? calmScriptFallback : roastScriptFallback;

      let scriptToSpeak = fallback;
      if (trimmedTitle) {
        const live = await fetchLivePreview(trimmedTitle, roastLevel, slot);
        if (live?.tts) {
          scriptToSpeak = live.tts;
        }
      }

      await speakClip({
        clipId,
        text: scriptToSpeak,
        toneMode,
        scenario: `add_preview_${slot}`,
      });
    },
    [
      calmScriptFallback,
      calmToneMode,
      fetchLivePreview,
      roastLevel,
      roastScriptFallback,
      roastToneMode,
      trimmedTitle,
    ],
  );

  const handleClose = useCallback(() => {
    if (recording) {
      voiceRecorder.cancel();
      setRecording(false);
    }
    setAddSheetOpen(false);
  }, [recording, setAddSheetOpen]);

  const applyParsedReminder = useCallback(
    async (recorded: RecordedAudioResult) => {
      setRecording(false);
      setParsingVoice(true);
      setVoiceHint(
        recorded.autoStopped
          ? '30s cap reached — transcribing via Saaras v4…'
          : 'Transcribing via Saaras v4…',
      );
      try {
        const stt = await apiClient.transcribeAudio(recorded.blob, {
          filename: recorded.filename,
          mode: 'codemix',
          include_task_keyterms: true,
        });
        const transcript = stt.transcript.trim();
        setRawTranscript(transcript);

        if (!hasMeaningfulTranscript(transcript)) {
          const retryMsg = "Couldn't catch that — try again.";
          setVoiceHint(retryMsg);
          setToast(retryMsg);
          return;
        }

        setVoiceHint('Parsing via Sarvam 105B…');
        const parsed = await apiClient.parseReminder({
          text: transcript,
          reference_iso: getNowLocalIso(),
          available_groups: [...GROUPS],
        });

        const parsedTitle = (parsed.title || '').trim();
        if (parsed.understood === false || !parsedTitle) {
          const retryMsg =
            "Couldn't understand a reminder from that audio. Please try again.";
          setVoiceHint(retryMsg);
          setToast(retryMsg);
          return;
        }

        setTitle(parsedTitle);
        setGroupName(parsed.group_name);
        setImportant(parsed.important);
        setRoastLevel(parsed.roast_level);

        const dueMs = parseIsoTimestamp(parsed.due_at);
        if (dueMs !== null) {
          const parsedLocal = utcMsToLocalParts(dueMs, tzOffsetMinutes);
          const parsedDateParts: LocalDateParts = {
            year: parsedLocal.year,
            month: parsedLocal.month,
            day: parsedLocal.day,
          };
          const tomorrowParts = addLocalDays(todayParts, 1);

          if (isSameLocalDate(parsedDateParts, todayParts)) {
            setDay('today');
            setCustomDate(null);
          } else if (isSameLocalDate(parsedDateParts, tomorrowParts)) {
            setDay('tomorrow');
            setCustomDate(null);
          } else {
            setDay('custom');
            setCustomDate(parsedDateParts);
          }
          // Snaps all 3 drums cleanly to the parsed time
          setPickerTime({
            hour12: parsedLocal.hour12,
            minute: parsedLocal.minute,
            period: parsedLocal.period,
          });
        }

        let snappedNudgeShort: string | null = null;
        if (
          typeof parsed.first_nudge_minutes === 'number' &&
          Number.isFinite(parsed.first_nudge_minutes)
        ) {
          const idx = snapNudgeOffsetIndex(parsed.first_nudge_minutes);
          setNudgeIndex(idx);
          snappedNudgeShort = NUDGE_OFFSETS[idx].shortLabel;
        }

        const roastLabel =
          ROAST_LEVELS.find((lvl) => lvl.id === parsed.roast_level)?.label ??
          parsed.roast_level;
        const summaryParts: string[] = ['Parsed'];
        if (typeof parsed.nudge_count === 'number' && parsed.nudge_count >= 1) {
          summaryParts.push(
            `${parsed.nudge_count} ${parsed.nudge_count === 1 ? 'nudge' : 'nudges'}`,
          );
        }
        if (snappedNudgeShort) {
          summaryParts.push(snappedNudgeShort);
        }
        summaryParts.push(roastLabel);

        const summary =
          summaryParts.length > 2
            ? summaryParts.join(' · ')
            : `Parsed via Saaras + 105B · ${roastLabel}`;

        setVoiceHint(summary);
        setToast(summary);

        // Pre-fetch natural live preview lines right after voice dictation succeeds
        if (parsedTitle) {
          void Promise.allSettled([
            fetchLivePreview(parsedTitle, parsed.roast_level, 'calm'),
            fetchLivePreview(parsedTitle, parsed.roast_level, 'roast'),
          ]);
        }
      } catch (err) {
        if (err instanceof ApiError && err.status === 422) {
          const retryMsg =
            err.message ||
            "Couldn't understand a reminder from that audio. Please try again.";
          setVoiceHint(retryMsg);
          setToast(retryMsg);
        } else if (err instanceof ApiError) {
          setVoiceHint(`Voice parse failed: ${err.message}`);
          setToast(`Parse error: ${err.message}`);
        } else {
          setVoiceHint('Voice dictation failed.');
          setToast('Voice dictation failed.');
        }
      } finally {
        setParsingVoice(false);
      }
    },
    [fetchLivePreview, setToast],
  );

  const handleMicClick = async () => {
    if (recording) {
      try {
        const result = await voiceRecorder.stop();
        await applyParsedReminder(result);
      } catch {
        setRecording(false);
      }
      return;
    }

    if (!isVoiceRecordingSupported()) {
      setToast('Microphone requires HTTPS and MediaRecorder support.');
      return;
    }

    // Reset prior transcript and error/status hints before starting a new capture
    setRawTranscript(null);
    setVoiceHint(null);

    try {
      setRecording(true);
      setVoiceHint('Listening via Saaras v4 (max 30s)… Tap mic again to stop.');
      await voiceRecorder.start({
        onAutoStop: (result) => {
          void applyParsedReminder(result);
        },
      });
    } catch (err) {
      setRecording(false);
      const msg = err instanceof Error ? err.message : 'Microphone unavailable.';
      setVoiceHint(msg);
      setToast(msg);
    }
  };

  const handleGroupSelect = (grp: string) => {
    setGroupName(grp);
    if (grp === 'Assignments') {
      setImportant(true);
    } else if (grp === 'Chores') {
      setImportant(false);
    }
  };

  const handleSave = async () => {
    const cleanTitle = title.trim();
    if (!cleanTitle || saving) {
      return;
    }
    setSaving(true);
    try {
      const dueAtIso = targetDateTime
        ? buildLocalIso(targetDateTime, tzOffsetMinutes)
        : null;

      await createTask({
        title: cleanTitle,
        group_name: groupName,
        due_at: dueAtIso,
        important,
        roast_level: roastLevel,
        first_nudge_minutes: noTime ? null : nudge.minutes,
      });

      setTitle('');
      resetToLiveDefaultTime();
      setNudgeIndex(1);
      setGroupName('Assignments');
      setImportant(true);
      setVoiceHint(null);
      setRawTranscript(null);
      setAddSheetOpen(false);
      setToast(`Added to ${groupName}.`);
    } catch (err) {
      setToast(
        err instanceof Error ? `Could not save: ${err.message}` : 'Could not save reminder.',
      );
    } finally {
      setSaving(false);
    }
  };

  const calmClipId = 'add-preview-calm';
  const roastClipId = 'add-preview-roast';
  const calmLoading =
    loadingPreview.calm || (activeClipId === calmClipId && audioStatus === 'loading');
  const calmPlaying = activeClipId === calmClipId && audioStatus === 'playing';
  const roastLoading =
    loadingPreview.roast || (activeClipId === roastClipId && audioStatus === 'loading');
  const roastPlaying = activeClipId === roastClipId && audioStatus === 'playing';

  return (
    <section
      className={`view ae-view${addSheetOpen ? '' : ' bottom'}`}
      id="vAddEd"
      aria-label="New reminder"
      aria-hidden={!addSheetOpen}
    >
      <div className="ae-bar">
        <button type="button" className="ae-cancel" onClick={handleClose}>
          Cancel
        </button>
        <span className="ae-bt">New reminder</span>
        <button
          type="button"
          className="ae-save"
          disabled={!title.trim() || saving}
          onClick={() => void handleSave()}
        >
          {saving ? 'Saving' : 'Save'}
        </button>
      </div>

      <div className="ae-body" ref={bodyRef}>
        <div className="ae-title-wrap">
          <input
            type="text"
            className="ae-title"
            value={title}
            placeholder="What are you avoiding?"
            aria-label="Reminder title"
            maxLength={60}
            autoComplete="off"
            onChange={(e) => setTitle(e.target.value)}
          />
          <button
            type="button"
            className={`ae-mic${recording ? ' rec' : ''}`}
            title={recording ? 'Stop dictation' : 'Dictate via Saaras STT'}
            aria-label={recording ? 'Stop voice dictation' : 'Dictate reminder'}
            disabled={parsingVoice}
            onClick={() => void handleMicClick()}
          >
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <rect x="9" y="3" width="6" height="11" rx="3" />
              <path d="M5 10a7 7 0 0 0 14 0M12 17v4M8 21h8" />
            </svg>
          </button>
        </div>
        <p className="ae-help">
          {voiceHint ??
            'Tap mic to dictate via Saaras + Sarvam 105B (e.g. "Reply to landlord tonight 8pm brutal")'}
        </p>
        {rawTranscript !== null ? (
          <p
            className="ae-help"
            style={{ marginTop: 4, color: '#8C8C8C', fontSize: 12 }}
          >
            {rawTranscript ? `Heard: "${rawTranscript}"` : 'Heard: (silence)'}
          </p>
        ) : null}

        {/* WHEN SECTION */}
        <section className="ae-sec" aria-label="When">
          <div className="ae-lh">
            <span className="lab">When</span>
            <button
              type="button"
              className="ae-nt"
              aria-pressed={noTime}
              onClick={() => {
                if (noTime) {
                  resetToLiveDefaultTime();
                } else {
                  setDay('none');
                }
              }}
            >
              No time
            </button>
          </div>

          <div className={`ae-when${noTime ? ' empty' : ''}`}>
            {noTime ? (
              <span
                className="ae-time-empty"
                aria-label="No reminder time set"
                data-testid="ae-time-empty"
              >
                --:--
              </span>
            ) : (
              <TimeWheelPicker
                hour12={pickerTime.hour12}
                minute={pickerTime.minute}
                period={pickerTime.period}
                onChange={(patch) =>
                  setPickerTime((prev) => ({ ...prev, ...patch }))
                }
              />
            )}
            <span className="ae-dtxt">{dayText}</span>
          </div>

          {isSelectedTimePast ? (
            <p className="ae-past-hint" role="status">
              Past time &middot; saves as overdue
            </p>
          ) : null}

          <div className="ae-chips">
            <button
              type="button"
              className={`ae-chip${day === 'today' ? ' on' : ''}`}
              onClick={() => {
                setDay('today');
                setCustomDate(null);
              }}
            >
              Today
            </button>
            <button
              type="button"
              className={`ae-chip${day === 'tomorrow' ? ' on' : ''}`}
              onClick={() => {
                setDay('tomorrow');
                setCustomDate(null);
              }}
            >
              Tomorrow
            </button>
            <label
              className={`ae-chip ae-date-chip${day === 'custom' ? ' on' : ''}`}
              onClick={() => {
                const input = dateInputRef.current;
                if (input && typeof input.showPicker === 'function') {
                  try {
                    input.showPicker();
                  } catch {
                    // Fallback to native input click/focus on Safari
                  }
                }
              }}
            >
              <span>
                {day === 'custom' && customDate
                  ? formatCalendarDateLabel(customDate)
                  : 'Pick date'}
              </span>
              <input
                ref={dateInputRef}
                type="date"
                className="ae-date-input"
                aria-label="Pick reminder date"
                min={minDateInputVal}
                value={dateInputVal}
                onChange={(e) => {
                  const parsedDate = parseDateInputValue(e.target.value);
                  if (!parsedDate) {
                    return;
                  }
                  const tomorrowParts = addLocalDays(todayParts, 1);
                  if (isSameLocalDate(parsedDate, todayParts)) {
                    setDay('today');
                    setCustomDate(null);
                  } else if (isSameLocalDate(parsedDate, tomorrowParts)) {
                    setDay('tomorrow');
                    setCustomDate(null);
                  } else {
                    setDay('custom');
                    setCustomDate(parsedDate);
                  }
                }}
              />
            </label>
          </div>

          {!noTime && firstNudge ? (
            <div className="ae-nudge">
              <div className="ae-row">
                <span style={{ color: '#8C8C8C' }}>First nudge</span>
                <button
                  type="button"
                  className="ae-nsel"
                  data-testid="ae-nudge-cycle"
                  onClick={() => setNudgeIndex((prev) => (prev + 1) % NUDGE_OFFSETS.length)}
                >
                  <span>{nudge.label}</span>
                  <span className="ae-nudge-time">
                    &middot;{' '}
                    {firstNudge.dayPrefix
                      ? `${firstNudge.dayPrefix} ${firstNudge.clockLabel}`
                      : firstNudge.clockLabel}
                  </span>
                  <span style={{ color: '#8C8C8C' }} aria-hidden="true">
                    &#8250;
                  </span>
                </button>
              </div>
            </div>
          ) : null}
        </section>

        {/* GROUP & IMPORTANT SECTION */}
        <section className="ae-sec" aria-label="Group">
          <span className="lab">Group</span>
          <div className="ae-chips">
            {GROUPS.map((grp) => (
              <button
                key={grp}
                type="button"
                className={`ae-chip${groupName === grp ? ' on' : ''}`}
                onClick={() => handleGroupSelect(grp)}
              >
                {grp}
              </button>
            ))}
          </div>

          <div
            className="ae-row"
            style={{ marginTop: 14, borderTop: '1px solid #1F1F1F', paddingTop: 8 }}
          >
            <span>
              <i className="dia" aria-hidden="true" />
              Important
            </span>
            <button
              type="button"
              className="ae-tg"
              role="switch"
              aria-checked={important}
              aria-label="Important"
              onClick={() => setImportant((prev) => !prev)}
            />
          </div>
        </section>

        {/* ROAST LEVEL & LIVE BULBUL PREVIEW */}
        <section className="ae-sec last" aria-label="Roast level">
          <span className="lab">Roast level &middot; bulbul:v4-pro Preview</span>
          <div className="ae-matrix" role="group" aria-label="Roast level">
            {ROAST_LEVELS.map((lvl) => (
              <button
                key={lvl.id}
                type="button"
                className={`ae-cell${roastLevel === lvl.id ? ' on' : ''}`}
                onClick={() => setRoastLevel(lvl.id)}
              >
                {lvl.label}
              </button>
            ))}
          </div>

          <div className="ae-prev" aria-live="polite">
            <div className="ae-ph">
              <div className="ae-ey-row">
                <div className="ae-ey">
                  <i aria-hidden="true" />
                  1st nudge &middot; Calm
                </div>
                <button
                  type="button"
                  className={`speak-mini${calmLoading ? ' loading' : ''}${
                    calmPlaying ? ' playing gentle-play' : ''
                  }`}
                  aria-label="Play 1st nudge calm preview"
                  disabled={loadingPreview.calm}
                  onClick={() => void handlePlayPreview('calm')}
                >
                  <span className="eq" aria-hidden="true">
                    <i />
                    <i />
                    <i />
                  </span>
                  <span>
                    {loadingPreview.calm
                      ? 'Writing…'
                      : calmLoading
                        ? 'Loading'
                        : calmPlaying
                          ? 'Playing'
                          : 'Play'}
                  </span>
                </button>
              </div>
              <p className="ae-pl calm">{calmDisplayText}</p>
            </div>

            <div className={`ae-ph${isGentlePreview ? '' : ' hot'}`}>
              <div className="ae-ey-row">
                <div className="ae-ey">
                  <i aria-hidden="true" />
                  <span>
                    3rd snooze &middot; {isGentlePreview ? 'Gentle' : 'Roast'}
                  </span>
                </div>
                <button
                  type="button"
                  className={`speak-mini${roastLoading ? ' loading' : ''}${
                    roastPlaying ? ' playing' : ''
                  }${isGentlePreview ? ' gentle-play' : ''}`}
                  aria-label="Play 3rd snooze roast preview"
                  disabled={loadingPreview.roast}
                  onClick={() => void handlePlayPreview('roast')}
                >
                  <span className="eq" aria-hidden="true">
                    <i />
                    <i />
                    <i />
                  </span>
                  <span>
                    {loadingPreview.roast
                      ? 'Writing…'
                      : roastLoading
                        ? 'Loading'
                        : roastPlaying
                          ? 'Playing'
                          : 'Play'}
                  </span>
                </button>
              </div>
              <p className="ae-pl">{roastDisplayText}</p>
              <span className="ae-tag-pill">{roastTagPillText}</span>
            </div>
          </div>
        </section>
      </div>
    </section>
  );
}
