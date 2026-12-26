import { useCallback, useMemo, useState } from 'react';

import { audioPlayer } from '../../adapters/audioPlayer';
import { speakClip } from '../../adapters/ttsController';
import { ApiError, apiClient } from '../../core/apiClient';
import { useRoastStore } from '../../core/store';
import { lintBulbulScript } from '../../core/tagLinter';
import type {
  BulbulLanguageCode,
  BulbulProSpeaker,
  MayuraOutputScript,
  ScriptCompareResponse,
  TTSResponse,
} from '../../core/types';

const PIVOT_FULL_SCRIPT =
  '<angry>Stats assignment... three snoozes! [SIGH]</angry> Wait—if tonight feels genuinely heavy, that is okay. It can wait.';
const PIVOT_GENTLE_ONLY_SCRIPT =
  'Wait—if tonight feels genuinely heavy, that is okay. Truly, it can wait. Rest tonight.';

const DEFAULT_MAYURA_SOURCE =
  'Stats assignment has three snoozes, just open question one tonight.';

const MAYURA_SCRIPTS: ReadonlyArray<{
  key: MayuraOutputScript;
  label: string;
  hint: string;
}> = [
  { key: 'roman', label: 'Romanized', hint: 'roman' },
  { key: 'fully-native', label: 'Fully Native', hint: 'fully-native' },
  {
    key: 'spoken-form-in-native',
    label: 'Spoken Native',
    hint: 'spoken-form-in-native',
  },
];

const WHISPER_VOICES: ReadonlyArray<{
  speaker: BulbulProSpeaker;
  languageCode: BulbulLanguageCode;
  label: string;
  oneSentence: string;
  twoSentence: string;
}> = [
  {
    speaker: 'neha_en_latenight',
    languageCode: 'en-IN',
    label: 'neha_en_latenight',
    oneSentence:
      '<whisper>Eleven forty-seven pm, still awake, and your list is still waiting.</whisper>',
    twoSentence:
      '<whisper>Eleven forty-seven pm, still awake, and your list is still waiting. Close your laptop and get some sleep.</whisper>',
  },
  {
    speaker: 'simran_hi_latenight',
    languageCode: 'hi-IN',
    label: 'simran_hi_latenight',
    oneSentence:
      '<whisper>रात के ग्यारह सैंतालीस हो गए, अभी तक जागे हो और list बाकी है।</whisper>',
    twoSentence:
      '<whisper>रात के ग्यारह सैंतालीस हो गए, अभी तक जागे हो। अब बस phone रखो और सो जाओ।</whisper>',
  },
  {
    speaker: 'dev_en_recovery',
    languageCode: 'en-IN',
    label: 'dev_en_recovery',
    oneSentence:
      '<whisper>Eleven forty-seven pm, still awake, and your list is still waiting.</whisper>',
    twoSentence:
      '<whisper>Eleven forty-seven pm, still awake, and your list is still waiting. Close your laptop and get some sleep.</whisper>',
  },
];

function shortId(id: string): string {
  if (!id) {
    return 'none';
  }
  return id.length <= 14 ? id : `${id.slice(0, 6)}…${id.slice(-5)}`;
}

export function StressPresets() {
  const voiceSettings = useRoastStore((s) => s.voiceSettings);
  const audioStatus = useRoastStore((s) => s.audioStatus);
  const activeClipId = useRoastStore((s) => s.activeClipId);
  const updateVoiceSettings = useRoastStore((s) => s.updateVoiceSettings);
  const setSandboxScript = useRoastStore((s) => s.setSandboxScript);
  const recordAudioClip = useRoastStore((s) => s.recordAudioClip);
  const setToast = useRoastStore((s) => s.setToast);

  // Preset 2: Mayura 3-script state
  const [mayuraSource, setMayuraSource] = useState<string>(DEFAULT_MAYURA_SOURCE);
  const [mayuraTarget, setMayuraTarget] = useState<'hi-IN' | 'ta-IN'>('hi-IN');
  const [mayuraLoading, setMayuraLoading] = useState<boolean>(false);
  const [mayuraResult, setMayuraResult] = useState<ScriptCompareResponse | null>(
    null,
  );
  const [mayuraClips, setMayuraClips] = useState<
    Partial<Record<MayuraOutputScript, TTSResponse>>
  >({});
  const [playingMayuraKey, setPlayingMayuraKey] =
    useState<MayuraOutputScript | null>(null);

  // Preset 3: Whisper clarity state
  const [whisperMode, setWhisperMode] = useState<'one' | 'two'>('one');

  const activeWhisperPreview = useMemo(() => {
    const sample = WHISPER_VOICES[0];
    return whisperMode === 'one' ? sample.oneSentence : sample.twoSentence;
  }, [whisperMode]);

  const whisperLint = useMemo(
    () => lintBulbulScript(activeWhisperPreview),
    [activeWhisperPreview],
  );
  const whisperFadeWarning = useMemo(
    () => whisperLint.issues.find((i) => i.code === 'whisper_fade_risk') ?? null,
    [whisperLint.issues],
  );

  // Preset 1 handlers
  const handleLoadPivot = useCallback(() => {
    setSandboxScript(PIVOT_FULL_SCRIPT, 'Preset 1 · Emotional Pivot');
    setToast('Loaded Emotional Pivot script into Sandbox.');
  }, [setSandboxScript, setToast]);

  const handlePlayPivotSameSpeaker = useCallback(async () => {
    updateVoiceSettings({ autoSwapGentleSpeaker: false });
    setSandboxScript(PIVOT_FULL_SCRIPT, 'Preset 1 · Same-Speaker Pivot');
    await speakClip({
      clipId: 'harness-preset-pivot-same',
      text: PIVOT_FULL_SCRIPT,
      toneMode: 'roast',
      overrideSpeaker: voiceSettings.speaker,
      scenario: 'preset_emotional_pivot_same',
    });
  }, [setSandboxScript, updateVoiceSettings, voiceSettings.speaker]);

  const handlePlayPivotAutoSwap = useCallback(async () => {
    updateVoiceSettings({ autoSwapGentleSpeaker: true });
    setSandboxScript(
      PIVOT_GENTLE_ONLY_SCRIPT,
      'Preset 1 · Auto-Swap (simran_en_therapist)',
    );
    await speakClip({
      clipId: 'harness-preset-pivot-swap',
      text: PIVOT_GENTLE_ONLY_SCRIPT,
      toneMode: 'gentle',
      overrideSpeaker: 'simran_en_therapist',
      languageCode: 'en-IN',
      scenario: 'preset_emotional_pivot_swap',
    });
  }, [setSandboxScript, updateVoiceSettings]);

  // Preset 2 handlers
  const handleRunMayuraCompare = useCallback(async () => {
    const clean = mayuraSource.trim();
    if (!clean || mayuraLoading) {
      return;
    }
    setMayuraLoading(true);
    setMayuraClips({});
    try {
      const res = await apiClient.compareScripts({
        text: clean,
        source_language_code: 'en-IN',
        target_language_code: mayuraTarget,
        mode: 'modern-colloquial',
      });
      setMayuraResult(res);
      setToast(
        `Mayura 3-script (${mayuraTarget}) ready in ${Math.round(res.total_latency_ms)} ms`,
      );
    } catch (err) {
      if (err instanceof ApiError) {
        setToast(`Mayura error (${err.status || err.code}): ${err.message}`);
      } else {
        setToast(
          err instanceof Error
            ? `Mayura error: ${err.message}`
            : 'Mayura 3-script compare failed.',
        );
      }
    } finally {
      setMayuraLoading(false);
    }
  }, [mayuraLoading, mayuraSource, mayuraTarget, setToast]);

  const handlePlayMayuraVariant = useCallback(
    async (scriptKey: MayuraOutputScript) => {
      if (!mayuraResult) {
        return;
      }
      const variant = mayuraResult.variants[scriptKey];
      if (!variant?.translated_text.trim()) {
        return;
      }

      const clipId = `harness-mayura-${scriptKey}`;
      if (
        activeClipId === clipId &&
        (audioStatus === 'playing' || audioStatus === 'loading')
      ) {
        audioPlayer.stop();
        return;
      }

      const targetLang = mayuraResult.target_language_code;
      const defaultTargetSpeaker: BulbulProSpeaker =
        targetLang === 'ta-IN'
          ? 'aravind_ta_suspense'
          : 'ritu_hi_social_lively';

      // Reuse already-synthesized clip if present without re-hitting API
      const existingClip = mayuraClips[scriptKey];
      if (existingClip) {
        const token = audioPlayer.beginLoading(clipId);
        recordAudioClip({
          clipId,
          script: variant.translated_text,
          speaker: existingClip.speaker,
          language_code: existingClip.language_code,
          tone_mode: 'roast',
          request_id: existingClip.request_id,
          warnings: existingClip.warnings,
          latency_ms: existingClip.latency_ms,
          cached: existingClip.cached,
          take_number: existingClip.take_number,
          streamed: false,
          audio_base64: existingClip.audio_base64,
          content_type: existingClip.content_type,
          pace: voiceSettings.pace,
          pitch: voiceSettings.pitch,
          loudness: voiceSettings.loudness,
          scenario: `mayura_${scriptKey}`,
          created_at: new Date().toISOString(),
        });
        await audioPlayer.playTtsResponse(existingClip, clipId, token);
        return;
      }

      const token = audioPlayer.beginLoading(clipId);
      setPlayingMayuraKey(scriptKey);
      try {
        const ttsRes = await apiClient.synthesizeTTS({
          text: variant.translated_text,
          language_code: targetLang,
          speaker: defaultTargetSpeaker,
          pace: voiceSettings.pace,
          pitch: voiceSettings.pitch,
          loudness: voiceSettings.loudness,
          speech_sample_rate: 22050,
          output_audio_codec: 'wav',
          force_new_take: false,
        });

        if (!audioPlayer.isCurrentToken(token)) {
          return;
        }

        setMayuraClips((prev) => ({ ...prev, [scriptKey]: ttsRes }));
        recordAudioClip({
          clipId,
          script: variant.translated_text,
          speaker: ttsRes.speaker,
          language_code: ttsRes.language_code,
          tone_mode: 'roast',
          request_id: ttsRes.request_id,
          warnings: ttsRes.warnings,
          latency_ms: ttsRes.latency_ms,
          cached: ttsRes.cached,
          take_number: ttsRes.take_number,
          streamed: false,
          audio_base64: ttsRes.audio_base64,
          content_type: ttsRes.content_type,
          pace: voiceSettings.pace,
          pitch: voiceSettings.pitch,
          loudness: voiceSettings.loudness,
          scenario: `mayura_${scriptKey}`,
          created_at: new Date().toISOString(),
        });

        await audioPlayer.playTtsResponse(ttsRes, clipId, token);
      } catch (err) {
        if (!audioPlayer.isCurrentToken(token)) {
          return;
        }
        audioPlayer.stop();
        if (err instanceof ApiError) {
          setToast(`Bulbul error (${err.status || err.code}): ${err.message}`);
        } else {
          setToast(
            err instanceof Error
              ? `Bulbul error: ${err.message}`
              : 'Could not synthesize Mayura variant.',
          );
        }
      } finally {
        setPlayingMayuraKey(null);
      }
    },
    [
      activeClipId,
      audioStatus,
      mayuraClips,
      mayuraResult,
      recordAudioClip,
      setToast,
      voiceSettings.loudness,
      voiceSettings.pace,
      voiceSettings.pitch,
    ],
  );

  // Preset 3 handler
  const handlePlayWhisperVoice = useCallback(
    async (entry: (typeof WHISPER_VOICES)[number]) => {
      const text =
        whisperMode === 'one' ? entry.oneSentence : entry.twoSentence;
      setSandboxScript(
        text,
        `Preset 3 · <whisper> ${whisperMode === 'one' ? '1-sent' : '2-sent'} · ${entry.speaker}`,
      );
      await speakClip({
        clipId: `harness-whisper-${entry.speaker}-${whisperMode}`,
        text,
        toneMode: 'calm',
        overrideSpeaker: entry.speaker,
        languageCode: entry.languageCode,
        scenario: `whisper_${whisperMode}sent_${entry.speaker}`,
      });
    },
    [setSandboxScript, whisperMode],
  );

  return (
    <section
      className="hcard"
      aria-label="Beta Tester Stress Presets"
      data-testid="stress-presets-card"
    >
      <div className="hcard-hd">
        <h2>Stress Presets &middot; Pro Benchmarks</h2>
        <span className="hmeta">Pivot · Mayura A/B/C · Whisper</span>
      </div>

      {/* PRESET 1: SAME-SPEAKER EMOTIONAL PIVOT */}
      <div className="preset-block">
        <div className="preset-hd">
          <b>1. Same-Speaker Emotional Pivot</b>
          <button
            type="button"
            className="text-link-btn"
            onClick={handleLoadPivot}
          >
            Load into Sandbox
          </button>
        </div>
        <p className="preset-desc">
          Tests <code>&lt;angry&gt;…&lt;/angry&gt;</code> &rarr; warm reassurance on{' '}
          <code>{voiceSettings.speaker}</code> vs Auto-switch (
          <code>simran_en_therapist</code>).
        </p>
        <div className="seg">
          <button
            type="button"
            className={`ghost${
              activeClipId === 'harness-preset-pivot-same' &&
              audioStatus !== 'idle'
                ? ' active-play'
                : ''
            }`}
            onClick={() => void handlePlayPivotSameSpeaker()}
          >
            Same-Speaker ({voiceSettings.speaker})
          </button>
          <button
            type="button"
            className={`ghost accent${
              activeClipId === 'harness-preset-pivot-swap' &&
              audioStatus !== 'idle'
                ? ' active-play'
                : ''
            }`}
            onClick={() => void handlePlayPivotAutoSwap()}
          >
            Auto-Swap (simran_en_therapist)
          </button>
        </div>
      </div>

      {/* PRESET 2: MAYURA V1 3-SCRIPT PRONUNCIATION A/B/C */}
      <div className="preset-block">
        <div className="preset-hd">
          <b>2. Mayura v1 3-Script A/B/C</b>
          <div className="lang-pills" role="group" aria-label="Mayura target language">
            <button
              type="button"
              aria-pressed={mayuraTarget === 'hi-IN'}
              onClick={() => setMayuraTarget('hi-IN')}
            >
              en &rarr; hi-IN
            </button>
            <button
              type="button"
              aria-pressed={mayuraTarget === 'ta-IN'}
              onClick={() => setMayuraTarget('ta-IN')}
            >
              en &rarr; ta-IN
            </button>
          </div>
        </div>
        <div className="quick-exc" style={{ marginTop: 6 }}>
          <input
            type="text"
            aria-label="English source text for Mayura 3-script compare"
            value={mayuraSource}
            onChange={(e) => setMayuraSource(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void handleRunMayuraCompare();
              }
            }}
            placeholder="English prompt to translate across 3 scripts..."
          />
          <button
            type="button"
            disabled={mayuraLoading || !mayuraSource.trim()}
            onClick={() => void handleRunMayuraCompare()}
            data-testid="btn-mayura-compare"
          >
            {mayuraLoading ? 'Running…' : 'Compare'}
          </button>
        </div>

        {mayuraResult ? (
          <div className="mayura-grid" data-testid="mayura-results-grid">
            {MAYURA_SCRIPTS.map(({ key, label, hint }) => {
              const variant = mayuraResult.variants[key];
              const clip = mayuraClips[key];
              const clipId = `harness-mayura-${key}`;
              const isPlaying =
                activeClipId === clipId && audioStatus === 'playing';
              const isLoading =
                playingMayuraKey === key ||
                (activeClipId === clipId && audioStatus === 'loading');

              return (
                <div
                  key={key}
                  className={`mayura-card${isPlaying ? ' playing' : ''}`}
                  data-testid={`mayura-card-${key}`}
                >
                  <div className="mayura-top">
                    <span className="mayura-lbl" title={hint}>
                      {label}
                    </span>
                    <button
                      type="button"
                      className={`take-btn play${isPlaying ? ' on' : ''}`}
                      style={{ flex: '0 0 auto', padding: '0 9px' }}
                      disabled={isLoading || !variant?.translated_text}
                      onClick={() => void handlePlayMayuraVariant(key)}
                      data-testid={`mayura-play-${key}`}
                    >
                      {isLoading ? '…' : isPlaying ? 'Stop' : 'Play'}
                    </button>
                  </div>
                  <p className="mayura-text">
                    {variant?.translated_text || '—'}
                  </p>
                  <div className="mayura-meta">
                    {clip ? (
                      <>
                        <span>{Math.round(clip.latency_ms)} ms</span>
                        <span
                          className={
                            clip.warnings.length > 0 ? 'warn-txt' : undefined
                          }
                          title={
                            clip.warnings.length > 0
                              ? clip.warnings.join(' | ')
                              : '0 warnings'
                          }
                        >
                          {clip.warnings.length}w
                        </span>
                        <span title={`request_id: ${clip.request_id}`}>
                          {shortId(clip.request_id)}
                        </span>
                      </>
                    ) : (
                      <span>
                        mayura {Math.round(variant?.latency_ms ?? 0)} ms &middot;{' '}
                        {hint}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        ) : null}
      </div>

      {/* PRESET 3: <whisper> CLARITY MATRIX */}
      <div className="preset-block">
        <div className="preset-hd">
          <b>3. &lt;whisper&gt; Clarity Matrix</b>
          <div
            className="lang-pills"
            role="group"
            aria-label="Whisper sentence length"
          >
            <button
              type="button"
              aria-pressed={whisperMode === 'one'}
              onClick={() => setWhisperMode('one')}
            >
              1-Sentence
            </button>
            <button
              type="button"
              aria-pressed={whisperMode === 'two'}
              onClick={() => setWhisperMode('two')}
            >
              2-Sentence
            </button>
          </div>
        </div>
        {whisperFadeWarning ? (
          <div className="warn-banner" style={{ marginTop: 6, marginBottom: 6 }}>
            whisper_fade_risk: {whisperFadeWarning.message}
          </div>
        ) : (
          <p className="preset-desc">
            Single-sentence <code>&lt;whisper&gt;</code> (docs recommended). Switch to
            2-Sentence to surface fade risk.
          </p>
        )}
        <div className="seg" style={{ marginTop: 6 }}>
          {WHISPER_VOICES.map((entry) => {
            const clipId = `harness-whisper-${entry.speaker}-${whisperMode}`;
            const isActive =
              activeClipId === clipId && audioStatus !== 'idle';
            return (
              <button
                key={entry.speaker}
                type="button"
                className={`ghost${isActive ? ' active-play' : ''}`}
                onClick={() => void handlePlayWhisperVoice(entry)}
              >
                {entry.label} ({entry.languageCode})
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
}
