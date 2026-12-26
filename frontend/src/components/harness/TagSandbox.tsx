import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { audioPlayer } from '../../adapters/audioPlayer';
import { speakClip } from '../../adapters/ttsController';
import { ApiError, apiClient } from '../../core/apiClient';
import { useRoastStore } from '../../core/store';
import { lintBulbulScript } from '../../core/tagLinter';
import {
  BULBUL_EMOTION_TAG_NAMES,
  BULBUL_MAX_CHARS,
  BULBUL_SOUND_TAGS,
  type BulbulEmotionTagName,
  type TTSResponse,
} from '../../core/types';
import { getVoicePack } from '../../core/voicePacks';

const EMOTION_TAG_ORDER: readonly BulbulEmotionTagName[] = [
  'angry',
  'confused',
  'whisper',
  'shout',
  'happy',
  'sad',
  'fear',
  'lust',
];

// Verify all 8 official emotion tags are represented in EMOTION_TAG_ORDER.
const ORDERED_EMOTIONS: readonly BulbulEmotionTagName[] =
  EMOTION_TAG_ORDER.length === BULBUL_EMOTION_TAG_NAMES.length
    ? EMOTION_TAG_ORDER
    : BULBUL_EMOTION_TAG_NAMES;

function findOpenEmotionTags(text: string): Set<string> {
  const stack: string[] = [];
  const tagRe = /<(\/?)(happy|sad|angry|fear|confused|lust|whisper|shout)>/g;
  for (const match of text.matchAll(tagRe)) {
    const isClose = Boolean(match[1]);
    const name = match[2];
    if (!isClose) {
      stack.push(name);
    } else {
      const idx = stack.lastIndexOf(name);
      if (idx !== -1) {
        stack.splice(idx, 1);
      }
    }
  }
  return new Set(stack);
}

function shortRequestId(id: string): string {
  if (!id) {
    return 'none';
  }
  if (id.length <= 16) {
    return id;
  }
  return `${id.slice(0, 8)}…${id.slice(-6)}`;
}

export function TagSandbox() {
  const voiceSettings = useRoastStore((s) => s.voiceSettings);
  const health = useRoastStore((s) => s.health);
  const audioStatus = useRoastStore((s) => s.audioStatus);
  const activeClipId = useRoastStore((s) => s.activeClipId);
  const lastClip = useRoastStore((s) => s.lastClip);
  const lastTakes = useRoastStore((s) => s.lastTakes);
  const script = useRoastStore((s) => s.sandboxScript);
  const syncedSourceLabel = useRoastStore((s) => s.sandboxSourceLabel);
  const setSandboxScript = useRoastStore((s) => s.setSandboxScript);
  const setLastTakes = useRoastStore((s) => s.setLastTakes);
  const recordAudioClip = useRoastStore((s) => s.recordAudioClip);
  const setToast = useRoastStore((s) => s.setToast);

  const [takesLoading, setTakesLoading] = useState<boolean>(false);
  const [takesTotalMs, setTakesTotalMs] = useState<number | null>(null);
  const [takesScript, setTakesScript] = useState<string>('');

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const lastSyncedCreatedAtRef = useRef<string | null>(null);

  // Sync automatically whenever any clip is played on the phone
  useEffect(() => {
    if (!lastClip?.script || !lastClip.created_at) {
      return;
    }
    if (lastSyncedCreatedAtRef.current === lastClip.created_at) {
      return;
    }
    lastSyncedCreatedAtRef.current = lastClip.created_at;

    // Only overwrite the sandbox when a phone clip plays (not harness's own playback)
    if (!lastClip.clipId.startsWith('harness-')) {
      setSandboxScript(lastClip.script, `Synced from phone · ${lastClip.speaker}`);
    }
  }, [lastClip, setSandboxScript]);

  const lint = useMemo(() => lintBulbulScript(script), [script]);
  const openEmotions = useMemo(() => findOpenEmotionTags(script), [script]);

  const hardErrors = useMemo(
    () => lint.issues.filter((issue) => issue.severity === 'error'),
    [lint.issues],
  );
  const softWarnings = useMemo(
    () => lint.issues.filter((issue) => issue.severity === 'warning'),
    [lint.issues],
  );

  const insertTokenAtCursor = useCallback(
    (token: string, wrapEmotionName?: BulbulEmotionTagName) => {
      const el = textareaRef.current;
      if (!el) {
        setSandboxScript(`${script}${token}`, null);
        return;
      }

      const start = el.selectionStart ?? script.length;
      const end = el.selectionEnd ?? start;
      const hasSelection = end > start;

      let inserted = token;
      let nextCaret = start + token.length;

      // If text is selected and an opening emotion tag is clicked, wrap the selection cleanly
      if (wrapEmotionName && hasSelection) {
        const selected = script.slice(start, end);
        inserted = `<${wrapEmotionName}>${selected}</${wrapEmotionName}>`;
        nextCaret = start + inserted.length;
      }

      const nextValue = `${script.slice(0, start)}${inserted}${script.slice(end)}`;
      setSandboxScript(nextValue, null);

      window.requestAnimationFrame(() => {
        if (!textareaRef.current) {
          return;
        }
        textareaRef.current.focus();
        textareaRef.current.setSelectionRange(nextCaret, nextCaret);
      });
    },
    [script, setSandboxScript],
  );

  const activePack = useMemo(
    () => getVoicePack(voiceSettings.packId),
    [voiceSettings.packId],
  );
  const isStreamActive =
    voiceSettings.streamingPreferred && Boolean(health?.streaming_enabled);

  const isPlayActive =
    activeClipId === 'harness-sandbox' &&
    (audioStatus === 'loading' || audioStatus === 'playing');
  const isRerollActive =
    activeClipId === 'harness-reroll' &&
    (audioStatus === 'loading' || audioStatus === 'playing');

  const handlePlayScript = useCallback(async () => {
    if (!lint.valid) {
      return;
    }
    await speakClip({
      clipId: 'harness-sandbox',
      text: script,
      toneMode: 'roast',
      overrideSpeaker: voiceSettings.speaker,
      scenario: 'sandbox',
    });
  }, [lint.valid, script, voiceSettings.speaker]);

  const handleRerollTake = useCallback(async () => {
    if (!lint.valid) {
      return;
    }
    await speakClip({
      clipId: 'harness-reroll',
      text: script,
      toneMode: 'roast',
      forceNewTake: true,
      overrideSpeaker: voiceSettings.speaker,
      scenario: 'sandbox_reroll',
    });
  }, [lint.valid, script, voiceSettings.speaker]);

  const handleAudition3Takes = useCallback(async () => {
    if (!lint.valid || takesLoading) {
      return;
    }
    audioPlayer.stop();
    setTakesLoading(true);
    try {
      const res = await apiClient.synthesizeTakes({
        text: script.trim(),
        language_code: activePack.languageCode,
        speaker: voiceSettings.speaker,
        pace: voiceSettings.pace,
        pitch: voiceSettings.pitch,
        loudness: voiceSettings.loudness,
        speech_sample_rate: 22050,
        output_audio_codec: 'wav',
        num_takes: 3,
      });

      setLastTakes(res.takes);
      setTakesTotalMs(res.total_latency_ms);
      setTakesScript(script.trim());

      // Surface Take #1 in live telemetry immediately
      const first = res.takes[0];
      if (first) {
        recordAudioClip({
          clipId: 'harness-take-1',
          script: script.trim(),
          speaker: first.speaker,
          language_code: first.language_code,
          tone_mode: 'roast',
          request_id: first.request_id,
          warnings: first.warnings,
          latency_ms: first.latency_ms,
          cached: first.cached,
          take_number: first.take_number,
          streamed: false,
          audio_base64: first.audio_base64,
          content_type: first.content_type,
          pace: voiceSettings.pace,
          pitch: voiceSettings.pitch,
          loudness: voiceSettings.loudness,
          scenario: 'sandbox_multi_take',
          created_at: new Date().toISOString(),
        });
      }

      setToast(
        `Auditioned ${res.takes.length} takes in ${Math.round(res.total_latency_ms)} ms`,
      );
    } catch (err) {
      if (err instanceof ApiError) {
        const retryNote =
          err.retryAfterSeconds !== undefined
            ? ` Retry in ${err.retryAfterSeconds}s.`
            : '';
        setToast(
          `Takes error (${err.status || err.code}): ${err.message}${retryNote}`,
        );
      } else {
        setToast(
          err instanceof Error
            ? `Takes error: ${err.message}`
            : 'Failed to audition 3 takes.',
        );
      }
    } finally {
      setTakesLoading(false);
    }
  }, [
    activePack.languageCode,
    lint.valid,
    recordAudioClip,
    script,
    setLastTakes,
    setToast,
    takesLoading,
    voiceSettings.loudness,
    voiceSettings.pace,
    voiceSettings.pitch,
    voiceSettings.speaker,
  ]);

  const handlePlayTake = useCallback(
    async (take: TTSResponse) => {
      const clipId = `harness-take-${take.take_number}`;
      if (
        activeClipId === clipId &&
        (audioStatus === 'playing' || audioStatus === 'loading')
      ) {
        audioPlayer.stop();
        return;
      }

      const token = audioPlayer.beginLoading(clipId);
      recordAudioClip({
        clipId,
        script: takesScript || script.trim(),
        speaker: take.speaker,
        language_code: take.language_code,
        tone_mode: 'roast',
        request_id: take.request_id,
        warnings: take.warnings,
        latency_ms: take.latency_ms,
        cached: take.cached,
        take_number: take.take_number,
        streamed: false,
        audio_base64: take.audio_base64,
        content_type: take.content_type,
        pace: voiceSettings.pace,
        pitch: voiceSettings.pitch,
        loudness: voiceSettings.loudness,
        scenario: 'sandbox_multi_take',
        created_at: new Date().toISOString(),
      });

      try {
        await audioPlayer.playTtsResponse(take, clipId, token);
      } catch (err) {
        if (!audioPlayer.isCurrentToken(token)) {
          return;
        }
        setToast(
          err instanceof Error ? `Playback error: ${err.message}` : 'Take playback failed.',
        );
      }
    },
    [
      activeClipId,
      audioStatus,
      recordAudioClip,
      script,
      setToast,
      takesScript,
      voiceSettings.loudness,
      voiceSettings.pace,
      voiceSettings.pitch,
    ],
  );

  const handleDownloadTake = useCallback((take: TTSResponse) => {
    const safeReq = (take.request_id || `take-${take.take_number}`).replace(
      /[^A-Za-z0-9_-]/g,
      '',
    );
    const filename = `bulbul-${take.speaker}-take${take.take_number}-${safeReq.slice(0, 12)}.wav`;
    audioPlayer.downloadBase64Audio(
      take.audio_base64,
      take.content_type || 'audio/wav',
      filename,
    );
  }, []);

  const canSanitize =
    lint.issues.length > 0 &&
    lint.sanitized_text.length > 0 &&
    lint.sanitized_text !== script;

  return (
    <section className="hcard" aria-label="12-Tag Performance Sandbox">
      <div className="hcard-hd">
        <h2>12-Tag Performance Sandbox</h2>
        <span className="hmeta">
          {syncedSourceLabel ?? '1 emotion + 1–2 sounds / sentence'}
        </span>
      </div>

      {/* Official 8 Emotion Tags + 4 Sound Tags */}
      <div className="tag-bar" role="toolbar" aria-label="Insert emotion and sound tags">
        {ORDERED_EMOTIONS.map((name) => (
          <button
            key={name}
            type="button"
            className="tag-chip"
            title={`Insert <${name}> (wraps selected text if highlighted)`}
            onClick={() => insertTokenAtCursor(`<${name}>`, name)}
          >
            &lt;{name}&gt;
          </button>
        ))}
        {BULBUL_SOUND_TAGS.map((tag) => (
          <button
            key={tag}
            type="button"
            className="tag-chip snd"
            title={`Insert sound effect ${tag} (never close sound tags)`}
            onClick={() => insertTokenAtCursor(tag)}
          >
            {tag}
          </button>
        ))}
      </div>

      {/* Closing Emotion Tag Buttons */}
      <div className="tag-bar close-bar" role="toolbar" aria-label="Insert closing emotion tags">
        <span className="tag-bar-lbl">Close</span>
        {ORDERED_EMOTIONS.map((name) => {
          const isOpen = openEmotions.has(name);
          return (
            <button
              key={`close-${name}`}
              type="button"
              className={`tag-chip close${isOpen ? ' open-match' : ''}`}
              title={`Insert closing </${name}> tag at cursor`}
              onClick={() => insertTokenAtCursor(`</${name}>`)}
            >
              &lt;/{name}&gt;
            </button>
          );
        })}
      </div>

      {/* Editable Script Textarea */}
      <textarea
        ref={textareaRef}
        id="harnessSandboxText"
        className={`script-ta${!lint.valid ? ' has-error' : ''}`}
        aria-label="Bulbul v4 Pro tagged script"
        value={script}
        onChange={(e) => {
          setSandboxScript(e.target.value, null);
        }}
        rows={3}
        spellCheck={false}
      />

      {/* Character Counter & Action Controls */}
      <div className="script-foot">
        <div className="script-meta-left">
          <span
            className={`char-cnt${lint.char_count > BULBUL_MAX_CHARS ? ' over' : ''}`}
            data-testid="sandbox-char-count"
          >
            {lint.char_count} / {BULBUL_MAX_CHARS} chars (tags included)
          </span>
          {lint.issues.length === 0 ? (
            <span className="lint-pill ok">
              Valid &middot; {lint.emotion_tags_found.length} emotion &middot;{' '}
              {lint.sound_tags_found.length} sound
            </span>
          ) : (
            <span className={`lint-pill${!lint.valid ? ' err' : ' warn'}`}>
              {hardErrors.length > 0
                ? `${hardErrors.length} error${hardErrors.length === 1 ? '' : 's'}`
                : `${softWarnings.length} warning${softWarnings.length === 1 ? '' : 's'}`}
            </span>
          )}
        </div>

        <div className="seg sandbox-actions">
          <button
            type="button"
            className={`ghost play-primary${isPlayActive ? ' active-play' : ''}`}
            disabled={!lint.valid || takesLoading}
            onClick={() => void handlePlayScript()}
          >
            {isPlayActive
              ? audioStatus === 'loading'
                ? isStreamActive
                  ? 'Streaming…'
                  : 'Loading…'
                : 'Stop'
              : isStreamActive
                ? 'Play Stream'
                : 'Play Script'}
          </button>

          <button
            type="button"
            className={`ghost accent${isRerollActive ? ' active-play' : ''}`}
            disabled={!lint.valid || takesLoading}
            title="POST /api/tts with force_new_take: true (bypasses cache)"
            onClick={() => void handleRerollTake()}
          >
            {isRerollActive && audioStatus === 'loading'
              ? 'Re-rolling…'
              : 'Re-roll Take'}
          </button>

          <button
            type="button"
            className="ghost"
            disabled={!lint.valid || takesLoading}
            title="POST /api/tts/takes (3 concurrent takes for A/B/C auditioning)"
            onClick={() => void handleAudition3Takes()}
          >
            {takesLoading ? 'Auditioning 3…' : 'Audition 3 Takes'}
          </button>
        </div>
      </div>

      {/* Live Client-Side Linter Errors & Warnings */}
      {lint.issues.length > 0 ? (
        <div className="lint-list" role="status" aria-live="polite">
          {hardErrors.map((issue, idx) => (
            <div key={`err-${issue.code}-${idx}`} className="lint-item err">
              <strong>ERROR</strong>
              <span>{issue.message}</span>
            </div>
          ))}
          {softWarnings.map((issue, idx) => (
            <div key={`warn-${issue.code}-${idx}`} className="lint-item warn">
              <strong>WARN</strong>
              <span>{issue.message}</span>
            </div>
          ))}
          {canSanitize ? (
            <div className="lint-fix-row">
              <button
                type="button"
                className="text-link-btn"
                onClick={() => {
                  setSandboxScript(lint.sanitized_text, null);
                }}
              >
                Auto-sanitize unsupported markup
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* 3-Take Audition Pills */}
      {lastTakes.length > 0 ? (
        <div className="takes-wrap" aria-label="Auditioned takes">
          <div className="takes-hd">
            <span className="hmeta">
              Multi-Take A/B/C
              {takesTotalMs !== null ? ` · ${Math.round(takesTotalMs)} ms total` : ''}
            </span>
            <button
              type="button"
              className="text-link-btn"
              onClick={() => {
                if (activeClipId?.startsWith('harness-take-')) {
                  audioPlayer.stop();
                }
                setLastTakes([]);
                setTakesTotalMs(null);
              }}
            >
              Clear takes
            </button>
          </div>

          <div className="takes-grid">
            {lastTakes.map((take) => {
              const takeClipId = `harness-take-${take.take_number}`;
              const isPlayingThis =
                activeClipId === takeClipId && audioStatus === 'playing';
              const isLoadingThis =
                activeClipId === takeClipId && audioStatus === 'loading';
              const warnCount = take.warnings.length;

              return (
                <div
                  key={`${take.take_number}-${take.request_id}`}
                  className={`take-pill${isPlayingThis ? ' playing' : ''}`}
                  data-testid={`take-pill-${take.take_number}`}
                >
                  <div className="take-top">
                    <b>Take #{take.take_number}</b>
                    <span className="doto take-lat">
                      {Math.round(take.latency_ms)}ms
                    </span>
                  </div>

                  <div className="take-meta">
                    <span
                      className="take-req"
                      title={`request_id: ${take.request_id}`}
                    >
                      {shortRequestId(take.request_id)}
                    </span>
                    <span
                      className={`take-warn${warnCount > 0 ? ' has-warn' : ''}`}
                      title={
                        warnCount > 0
                          ? take.warnings.join(' | ')
                          : 'Zero Bulbul warnings'
                      }
                    >
                      {warnCount} warn
                    </span>
                  </div>

                  <div className="take-actions">
                    <button
                      type="button"
                      className={`take-btn play${isPlayingThis ? ' on' : ''}`}
                      aria-label={
                        isPlayingThis
                          ? `Stop Take ${take.take_number}`
                          : `Play Take ${take.take_number}`
                      }
                      onClick={() => void handlePlayTake(take)}
                    >
                      {isLoadingThis
                        ? '…'
                        : isPlayingThis
                          ? 'Stop'
                          : 'Play'}
                    </button>
                    <button
                      type="button"
                      className="take-btn dl"
                      aria-label={`Download Take ${take.take_number} WAV`}
                      title="Download .wav"
                      onClick={() => handleDownloadTake(take)}
                    >
                      .wav
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
    </section>
  );
}
