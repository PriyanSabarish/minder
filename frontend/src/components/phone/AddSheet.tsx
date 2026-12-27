import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { speakClip } from '../../adapters/ttsController';
import {
  isVoiceRecordingSupported,
  voiceRecorder,
  type RecordedAudioResult,
} from '../../adapters/voiceRecorder';
import { ApiError, apiClient } from '../../core/apiClient';
import { parseIsoTimestamp } from '../../core/ordering';
import { useRoastStore } from '../../core/store';
import { stripBulbulTags } from '../../core/tagLinter';
import type { NumericRoastLevel, RoastLevelName, ToneMode } from '../../core/types';
import { getVoicePack, selectScriptText } from '../../core/voicePacks';

type DayOption = 'today' | 'tomorrow' | 'fri' | 'custom' | 'none';

const TIME_PRESETS: ReadonlyArray<{ hour: number; minute: number }> = [
  { hour: 9, minute: 0 },
  { hour: 12, minute: 0 },
  { hour: 17, minute: 0 },
  { hour: 20, minute: 0 },
];

const NUDGE_OFFSETS: ReadonlyArray<{ label: string; shortLabel: string; minutes: number }> = [
  { label: '1 hour before', shortLabel: '1h before', minutes: 60 },
  { label: '30 min before', shortLabel: '30m before', minutes: 30 },
  { label: 'At time', shortLabel: 'At time', minutes: 0 },
];

function formatLocalIsoWithOffset(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const year = date.getFullYear();
  const month = pad(date.getMonth() + 1);
  const day = pad(date.getDate());
  const hours = pad(date.getHours());
  const minutes = pad(date.getMinutes());
  const seconds = pad(date.getSeconds());

  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const absMin = Math.abs(offsetMin);
  const offH = pad(Math.floor(absMin / 60));
  const offM = pad(absMin % 60);

  return `${year}-${month}-${day}T${hours}:${minutes}:${seconds}${sign}${offH}:${offM}`;
}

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

const GROUPS = ['Assignments', 'People & admin', 'Chores', 'Other'] as const;

const ROAST_LEVELS: ReadonlyArray<{ id: RoastLevelName; label: string }> = [
  { id: 'gentle', label: 'Gentle' },
  { id: 'medium', label: 'Medium' },
  { id: 'brutal', label: 'Brutal' },
];

function hasMeaningfulTranscript(text: string): boolean {
  const matches = text.match(/[\p{L}\p{N}]/gu);
  return (matches?.length ?? 0) >= 2;
}

function formatClock12(hour: number, minute: number): { digits: string; period: 'AM' | 'PM' } {
  const normalizedMin = ((hour * 60 + minute) % 1440 + 1440) % 1440;
  const h24 = Math.floor(normalizedMin / 60);
  const m = normalizedMin % 60;
  const h12 = h24 % 12 || 12;
  return {
    digits: `${h12}:${String(m).padStart(2, '0')}`,
    period: h24 < 12 ? 'AM' : 'PM',
  };
}

function getNextFriday(from: Date): Date {
  const d = new Date(from);
  const day = d.getDay();
  const delta = (5 - day + 7) % 7 || 7;
  d.setDate(d.getDate() + delta);
  return d;
}

function resolveTargetDate(day: DayOption, customDate: Date | null): Date | null {
  if (day === 'none') {
    return null;
  }
  const now = new Date();
  if (day === 'today') {
    return new Date(now.getFullYear(), now.getMonth(), now.getDate());
  }
  if (day === 'tomorrow') {
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  }
  if (day === 'fri') {
    const fri = getNextFriday(now);
    return new Date(fri.getFullYear(), fri.getMonth(), fri.getDate());
  }
  if (day === 'custom' && customDate) {
    return new Date(customDate.getFullYear(), customDate.getMonth(), customDate.getDate());
  }
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

function formatDayText(day: DayOption, customDate: Date | null): string {
  if (day === 'none') {
    return 'No time set';
  }
  const target = resolveTargetDate(day, customDate);
  if (!target) {
    return 'No time set';
  }
  const weekday = target.toLocaleDateString('en-GB', { weekday: 'short' });
  const dateNum = target.getDate();
  const month = target.toLocaleDateString('en-GB', { month: 'short' });
  return `${weekday} ${dateNum} ${month}`;
}

export function AddSheet() {
  const addSheetOpen = useRoastStore((s) => s.addSheetOpen);
  const setAddSheetOpen = useRoastStore((s) => s.setAddSheetOpen);
  const voiceSettings = useRoastStore((s) => s.voiceSettings);
  const audioStatus = useRoastStore((s) => s.audioStatus);
  const activeClipId = useRoastStore((s) => s.activeClipId);
  const createTask = useRoastStore((s) => s.createTask);
  const setToast = useRoastStore((s) => s.setToast);

  const [title, setTitle] = useState('');
  const [day, setDay] = useState<DayOption>('today');
  const [customDate, setCustomDate] = useState<Date | null>(null);
  const [timeIndex, setTimeIndex] = useState(2); // 5:00 PM
  const [customTime, setCustomTime] = useState<{ hour: number; minute: number } | null>(null);
  const [nudgeIndex, setNudgeIndex] = useState(0);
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
  const [previewCache, setPreviewCache] = useState<Record<string, string>>({});
  const [loadingPreview, setLoadingPreview] = useState<{
    calm: boolean;
    roast: boolean;
  }>({ calm: false, roast: false });

  const bodyRef = useRef<HTMLDivElement | null>(null);
  const previewCacheRef = useRef<Record<string, string>>({});
  previewCacheRef.current = previewCache;

  // Sync default roast level and scroll to top each time sheet opens
  useEffect(() => {
    if (addSheetOpen) {
      setRoastLevel(voiceSettings.defaultRoastLevel);
      setVoiceHint(null);
      setRawTranscript(null);
      if (bodyRef.current) {
        bodyRef.current.scrollTop = 0;
      }
    }
  }, [addSheetOpen, voiceSettings.defaultRoastLevel]);

  const activeTime = customTime ?? TIME_PRESETS[timeIndex];
  const noTime = day === 'none';
  const clock = formatClock12(activeTime.hour, activeTime.minute);
  const nudge = NUDGE_OFFSETS[nudgeIndex];
  const nudgeClock = formatClock12(activeTime.hour, activeTime.minute - nudge.minutes);
  const dayText = useMemo(() => formatDayText(day, customDate), [customDate, day]);

  const pack = useMemo(() => getVoicePack(voiceSettings.packId), [voiceSettings.packId]);
  const previewTitle = title.trim() || 'Stats assignment';
  const previewTimeLabel = noTime
    ? null
    : `${clock.digits.replace(/:00$/, '')} ${clock.period}`;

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

  const cachedCalmScript = trimmedTitle
    ? previewCache[buildPreviewKey(trimmedTitle, roastLevel, calmToneMode)] ?? null
    : null;
  const cachedRoastScript = trimmedTitle
    ? previewCache[buildPreviewKey(trimmedTitle, roastLevel, roastToneMode)] ?? null
    : null;

  const rawRoastScript = cachedRoastScript ?? roastScriptFallback;
  const roastScript = isGentlePreview ? stripBulbulTags(rawRoastScript) : rawRoastScript;
  const calmDisplayText = stripBulbulTags(cachedCalmScript ?? calmScriptFallback);
  const roastDisplayText = stripBulbulTags(roastScript);

  const fetchLivePreview = useCallback(
    async (
      taskTitle: string,
      lvl: RoastLevelName,
      slot: 'calm' | 'roast',
    ): Promise<string | null> => {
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
        const generated = res.script.trim();
        if (!generated) {
          return null;
        }
        setPreviewCache((prev) => ({ ...prev, [cacheKey]: generated }));
        return generated;
      } catch {
        return null;
      } finally {
        setLoadingPreview((prev) => ({ ...prev, [slot]: false }));
      }
    },
    [
      buildPreviewKey,
      pack.languageCode,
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
        if (live) {
          scriptToSpeak = live;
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
          reference_iso: formatLocalIsoWithOffset(new Date()),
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
          const parsedDate = new Date(dueMs);
          const now = new Date();
          const sameDay = (a: Date, b: Date) =>
            a.getFullYear() === b.getFullYear() &&
            a.getMonth() === b.getMonth() &&
            a.getDate() === b.getDate();

          const tomorrow = new Date(now);
          tomorrow.setDate(now.getDate() + 1);
          const nextFri = getNextFriday(now);

          if (sameDay(parsedDate, now)) {
            setDay('today');
            setCustomDate(null);
          } else if (sameDay(parsedDate, tomorrow)) {
            setDay('tomorrow');
            setCustomDate(null);
          } else if (sameDay(parsedDate, nextFri)) {
            setDay('fri');
            setCustomDate(null);
          } else {
            setDay('custom');
            setCustomDate(parsedDate);
          }
          setCustomTime({
            hour: parsedDate.getHours(),
            minute: parsedDate.getMinutes(),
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
      let dueAtIso: string | null = null;
      const targetDate = resolveTargetDate(day, customDate);
      if (targetDate) {
        targetDate.setHours(activeTime.hour, activeTime.minute, 0, 0);
        dueAtIso = targetDate.toISOString();
      }

      await createTask({
        title: cleanTitle,
        group_name: groupName,
        due_at: dueAtIso,
        important,
        roast_level: roastLevel,
      });

      setTitle('');
      setDay('today');
      setCustomDate(null);
      setCustomTime(null);
      setTimeIndex(2);
      setNudgeIndex(0);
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
              onClick={() => setDay((prev) => (prev === 'none' ? 'today' : 'none'))}
            >
              No time
            </button>
          </div>

          <div className="ae-when">
            <button
              type="button"
              className={`ae-tbtn${noTime ? ' off' : ''}`}
              aria-label="Cycle reminder time"
              onClick={() => {
                if (noTime) {
                  setDay('today');
                } else {
                  setCustomTime(null);
                  setTimeIndex((prev) => (prev + 1) % TIME_PRESETS.length);
                }
              }}
            >
              <span className="doto">{noTime ? '--:--' : clock.digits}</span>
              <span className="ap">{noTime ? '' : clock.period}</span>
            </button>
            <span className="ae-dtxt">{dayText}</span>
          </div>

          <div className="ae-chips">
            {(
              [
                ['today', 'Today'],
                ['tomorrow', 'Tomorrow'],
                ['fri', 'Fri'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`ae-chip${day === key ? ' on' : ''}`}
                onClick={() => {
                  setDay(key);
                  setCustomDate(null);
                }}
              >
                {label}
              </button>
            ))}
          </div>

          {!noTime ? (
            <div className="ae-nudge">
              <div className="ae-row">
                <span style={{ color: '#8C8C8C' }}>First nudge</span>
                <button
                  type="button"
                  className="ae-nsel"
                  onClick={() => setNudgeIndex((prev) => (prev + 1) % NUDGE_OFFSETS.length)}
                >
                  <span>{nudge.label}</span>
                  <span style={{ color: '#8C8C8C' }}>
                    &middot; {nudgeClock.digits} {nudgeClock.period.toLowerCase()}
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
              <span className="ae-tag-pill">{roastScript}</span>
            </div>
          </div>
        </section>
      </div>
    </section>
  );
}
