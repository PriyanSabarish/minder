/**
 * Browser TTS playback orchestrator connecting apiClient, audioPlayer, and useRoastStore.
 * Supports both REST (/api/tts) and streaming (/api/tts/stream), cancels overlapping clips
 * cleanly, and updates live audio/telemetry state in the store.
 */

import { ApiError, apiClient } from '../core/apiClient';
import { parseIsoTimestamp } from '../core/ordering';
import { useRoastStore } from '../core/store';
import {
  BULBUL_MAX_CHARS,
  type BulbulLanguageCode,
  type BulbulProSpeaker,
  type NumericRoastLevel,
  type TaskRecord,
  type ToneMode,
} from '../core/types';
import {
  getVoicePack,
  resolveSpeakerForTone,
  selectScriptText,
} from '../core/voicePacks';
import { audioPlayer } from './audioPlayer';

export interface SpeakClipOptions {
  clipId: string;
  text: string;
  toneMode: ToneMode;
  lateNight?: boolean;
  forceNewTake?: boolean;
  overrideSpeaker?: BulbulProSpeaker;
  languageCode?: BulbulLanguageCode;
  scenario?: string;
}

let audioSubscriptionBound = false;

export function bindAudioPlayerToStore(): () => void {
  if (audioSubscriptionBound) {
    return () => {};
  }
  audioSubscriptionBound = true;
  const unsub = audioPlayer.subscribe((snapshot) => {
    useRoastStore
      .getState()
      .setAudioState(snapshot.status, snapshot.activeClipId, snapshot.error);
  });
  return () => {
    audioSubscriptionBound = false;
    unsub();
  };
}

export async function speakClip(options: SpeakClipOptions): Promise<void> {
  const store = useRoastStore.getState();
  const trimmed = options.text.trim();
  if (!trimmed) {
    return;
  }

  // Toggle stop if tapping the currently active clip while playing/loading
  const current = audioPlayer.getState();
  if (
    current.activeClipId === options.clipId &&
    (current.status === 'playing' || current.status === 'loading') &&
    !options.forceNewTake
  ) {
    audioPlayer.stop();
    return;
  }

  if (trimmed.length > BULBUL_MAX_CHARS) {
    store.setToast(`Bulbul v4 Pro limit is ${BULBUL_MAX_CHARS} chars (tags included).`);
    return;
  }

  const settings = store.voiceSettings;
  const pack = getVoicePack(settings.packId);
  const languageCode: BulbulLanguageCode = options.languageCode ?? pack.languageCode;
  const effectiveTone: ToneMode =
    settings.packId === 'gentle_only' ? 'gentle' : options.toneMode;
  const speaker = resolveSpeakerForTone(settings, effectiveTone, {
    lateNight: options.lateNight,
    overrideSpeaker: options.overrideSpeaker,
  });

  const token = audioPlayer.beginLoading(options.clipId);
  const useStream =
    settings.streamingPreferred &&
    Boolean(store.health?.streaming_enabled) &&
    !options.forceNewTake;

  try {
    if (useStream) {
      const streamRes = await apiClient.streamTTS({
        text: trimmed,
        language_code: languageCode,
        speaker,
        pace: settings.pace,
        pitch: settings.pitch,
        loudness: settings.loudness,
        speech_sample_rate: 22050,
        output_audio_codec: 'mp3',
      });

      if (!audioPlayer.isCurrentToken(token)) {
        void streamRes.stream?.cancel().catch(() => {});
        return;
      }

      const takeNum = store.nextTakeNumber(`${speaker}|${trimmed}`, false);
      store.recordAudioClip({
        clipId: options.clipId,
        script: trimmed,
        speaker,
        language_code: languageCode,
        tone_mode: effectiveTone,
        request_id: 'stream',
        warnings: streamRes.warnings,
        latency_ms: streamRes.latencyMs,
        cached: false,
        take_number: takeNum,
        streamed: true,
        content_type: streamRes.contentType,
        pace: settings.pace,
        pitch: settings.pitch,
        loudness: settings.loudness,
        scenario: options.scenario ?? options.clipId,
        created_at: new Date().toISOString(),
      });

      await audioPlayer.playStream(streamRes, options.clipId, token);
      return;
    }

    const res = await apiClient.synthesizeTTS({
      text: trimmed,
      language_code: languageCode,
      speaker,
      pace: settings.pace,
      pitch: settings.pitch,
      loudness: settings.loudness,
      speech_sample_rate: 22050,
      output_audio_codec: 'wav',
      force_new_take: Boolean(options.forceNewTake),
    });

    if (!audioPlayer.isCurrentToken(token)) {
      return;
    }

    store.recordAudioClip({
      clipId: options.clipId,
      script: trimmed,
      speaker: res.speaker,
      language_code: res.language_code,
      tone_mode: effectiveTone,
      request_id: res.request_id,
      warnings: res.warnings,
      latency_ms: res.latency_ms,
      cached: res.cached,
      take_number: res.take_number,
      streamed: false,
      audio_base64: res.audio_base64,
      content_type: res.content_type,
      pace: settings.pace,
      pitch: settings.pitch,
      loudness: settings.loudness,
      scenario: options.scenario ?? options.clipId,
      created_at: new Date().toISOString(),
    });

    await audioPlayer.playTtsResponse(res, options.clipId, token);
  } catch (err) {
    if (!audioPlayer.isCurrentToken(token)) {
      return;
    }
    audioPlayer.stop();
    if (err instanceof ApiError) {
      const retryNote =
        err.retryAfterSeconds !== undefined
          ? ` Retry in ${err.retryAfterSeconds}s.`
          : '';
      store.setToast(`Voice error (${err.status || err.code}): ${err.message}${retryNote}`);
    } else {
      store.setToast(
        err instanceof Error ? `Voice error: ${err.message}` : 'Voice playback failed.',
      );
    }
  }
}

function formatDueForSpeech(dueAt: string | null): string | null {
  const ts = parseIsoTimestamp(dueAt);
  if (ts === null) {
    return null;
  }
  const date = new Date(ts);
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const hour12 = hours % 12 || 12;
  const suffix = hours < 12 ? 'am' : 'pm';
  return minutes === 0
    ? `${hour12} ${suffix}`
    : `${hour12}:${String(minutes).padStart(2, '0')} ${suffix}`;
}

/**
 * Shared snooze escalation flow used identically by Phone TaskRow (+1z)
 * and Desktop Harness DemoTriggers ("Snooze +1 (Escalate)").
 */
export async function escalateTaskSnooze(
  task: TaskRecord,
  options?: { onPromoted?: () => void },
): Promise<TaskRecord | null> {
  const store = useRoastStore.getState();
  const voiceSettings = store.voiceSettings;
  const pack = getVoicePack(voiceSettings.packId);

  const updated = await store.snoozeTask(task.id);
  if (!updated) {
    return null;
  }

  const nextCount = updated.snooze_count;
  const isGentle = updated.gentle_mode || voiceSettings.packId === 'gentle_only';
  const toneMode: ToneMode = isGentle
    ? 'gentle'
    : nextCount >= 3
      ? 'roast'
      : nextCount === 2
        ? 'tease'
        : 'calm';

  const numericLevel: NumericRoastLevel = isGentle
    ? 0
    : nextCount >= 3
      ? 3
      : nextCount === 2
        ? 2
        : 1;

  if (nextCount >= 3) {
    store.setToast(`${task.title}: Dodged (${nextCount}×) → promoted to carousel`);
    options?.onPromoted?.();
  } else if (nextCount === 2) {
    store.setToast(`${task.title}: Snooze 2 (Sarcastic)`);
  } else {
    store.setToast(`${task.title}: Snooze 1 (Calm)`);
  }

  let scriptToSpeak: string;
  if (isGentle) {
    scriptToSpeak = selectScriptText(
      pack.roastPreview(task.title, 'gentle'),
      voiceSettings.nativeScript,
    );
  } else if (nextCount === 1) {
    scriptToSpeak = selectScriptText(
      pack.calmPreview(task.title, formatDueForSpeech(task.due_at)),
      voiceSettings.nativeScript,
    );
  } else {
    const fallbackVariant =
      nextCount >= 3
        ? pack.roastPreview(task.title, task.roast_level)
        : pack.sarcasticNudge(task.title);
    scriptToSpeak = selectScriptText(fallbackVariant, voiceSettings.nativeScript);

    try {
      const roastRes = await apiClient.generateRoast({
        task: task.title,
        snooze_count: nextCount,
        tone_mode: toneMode,
        roast_level: numericLevel,
        voice_pack: voiceSettings.packId,
        language_code: pack.languageCode,
        native_script: voiceSettings.nativeScript,
        late_night: false,
      });
      if (roastRes.script.trim()) {
        scriptToSpeak = roastRes.script.trim();
      }
    } catch {
      // Fall back cleanly to voice pack script if 105B is temporarily unavailable
    }
  }

  if (nextCount >= 3) {
    store.setCarouselScript(task.id, scriptToSpeak);
  }

  void speakClip({
    clipId: nextCount >= 3 ? `card:${task.id}` : `snooze:${task.id}:${nextCount}`,
    text: scriptToSpeak,
    toneMode,
    scenario: `snooze_${nextCount}`,
  });

  return updated;
}
