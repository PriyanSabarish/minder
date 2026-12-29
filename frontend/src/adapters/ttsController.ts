/**
 * Browser TTS playback orchestrator connecting apiClient, audioPlayer, and useRoastStore.
 * Supports both REST (/api/tts) and streaming (/api/tts/stream), cancels overlapping clips
 * cleanly, and updates live audio/telemetry state in the store.
 */

import { ApiError, apiClient, sendNudgeReply } from './apiClient';
import { getLocalTzOffsetMinutes, getNowLocalIso } from './useLiveClock';
import type { SilentEscapeKind } from '../core/livingCardMachine';
import { parseIsoTimestamp } from '../core/ordering';
import { stripBulbulTags } from '../core/tagLinter';
import {
  addLocalDays,
  buildLocalIso,
  formatUtcMsAsLocalIso,
  utcMsToLocalParts,
} from '../core/timeMapping';
import { useRoastStore } from '../core/store';
import {
  BULBUL_MAX_CHARS,
  type BriefingRequest,
  type BriefingResponse,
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
import {
  audioPlayer,
  decodeBase64ToAudioBlob,
  isAutoplayBlockedError,
  isIOSSafariBrowser,
} from './audioPlayer';
import {
  recordUntilSilence,
  type SilenceRecordingHandle,
} from './voiceRecorder';

export interface SpeakClipOptions {
  clipId: string;
  text: string;
  toneMode: ToneMode;
  lateNight?: boolean;
  forceNewTake?: boolean;
  overrideSpeaker?: BulbulProSpeaker;
  languageCode?: BulbulLanguageCode;
  scenario?: string;
  silentAutoplayFail?: boolean;
  onAutoplayBlocked?: () => void;
  onPlaybackStarted?: () => void;
  prebufferedBlob?: Blob | null;
}

export interface SpeakClipResult {
  played: boolean;
  autoplayBlocked: boolean;
  bufferedBlob?: Blob | null;
}

let audioSubscriptionBound = false;
let briefingSessionAutoplayClaimed = false;
let briefingSessionAutoplaySuppressed = false;
const inflightBriefingRequests = new Map<string, Promise<BriefingResponse | null>>();
const unlockedAudioBlobCache = new Map<string, Blob>();

/**
 * Synchronously prime HTMLAudioElement inside a direct user tap/click gesture
 * (required by iOS Safari before awaiting POST /api/tts).
 */
export function unlockAudioForGesture(): void {
  audioPlayer.unlockForGesture();
}

/**
 * Suppress app-open briefing autoplay for this session (e.g. when cold-launched
 * from a push notification ?nudge=<taskId> deep link) BEFORE stripping ?nudge= from URL.
 */
export function suppressBriefingSessionAutoplay(): void {
  briefingSessionAutoplaySuppressed = true;
  briefingSessionAutoplayClaimed = true;
  useRoastStore.getState().markBriefingAutoplayAttempted();
  stopBriefingAudio();
}

export function isBriefingAutoplaySuppressed(): boolean {
  return briefingSessionAutoplaySuppressed;
}

/**
 * StrictMode-safe one-shot session gate for app-open voice briefing autoplay.
 */
export function claimBriefingSessionAutoplay(): boolean {
  if (briefingSessionAutoplayClaimed || briefingSessionAutoplaySuppressed) {
    return false;
  }
  const store = useRoastStore.getState();
  if (store.briefingAutoplayAttempted) {
    briefingSessionAutoplayClaimed = true;
    return false;
  }
  briefingSessionAutoplayClaimed = true;
  store.markBriefingAutoplayAttempted();
  return true;
}

/**
 * Fetch and cache POST /api/briefing per cacheKey, deduplicating concurrent
 * calls across React StrictMode double-mounts.
 */
export function fetchAndCacheBriefing(
  cacheKey: string,
  req: BriefingRequest,
): Promise<BriefingResponse | null> {
  const cached = useRoastStore.getState().briefingCache[cacheKey];
  if (cached) {
    return Promise.resolve(cached);
  }
  const existing = inflightBriefingRequests.get(cacheKey);
  if (existing) {
    return existing;
  }
  const promise = apiClient
    .generateBriefing(req)
    .then((res) => {
      if (res && Array.isArray(res.greetings) && res.greetings.length > 0) {
        const store = useRoastStore.getState();
        store.setCachedBriefing(cacheKey, res);
        store.recordWriterMeta({
          op: 'briefing',
          source: res.source ?? (res.model === 'local-fallback' ? 'fallback' : 'sarvam'),
          model: res.model,
          fallback_reason: res.fallback_reason ?? null,
          latency_ms: res.latency_ms,
          created_at: new Date().toISOString(),
        });
        return res;
      }
      useRoastStore.getState().recordWriterMeta({
        op: 'briefing',
        source: 'fallback',
        model: 'local-fallback',
        fallback_reason: 'empty_briefing_response',
        created_at: new Date().toISOString(),
      });
      return null;
    })
    .catch((err) => {
      const reason =
        err instanceof ApiError
          ? `client_http_${err.status || err.code}`
          : 'client_network_error';
      useRoastStore.getState().recordWriterMeta({
        op: 'briefing',
        source: 'fallback',
        model: 'local-fallback',
        fallback_reason: reason,
        created_at: new Date().toISOString(),
      });
      return null;
    })
    .finally(() => {
      inflightBriefingRequests.delete(cacheKey);
    });

  inflightBriefingRequests.set(cacheKey, promise);
  return promise;
}

/**
 * Stop any active app-open briefing/greeting playback and clear pending unlock UI.
 */
export function stopBriefingAudio(): void {
  const store = useRoastStore.getState();
  if (store.briefingUnlockPending) {
    store.setBriefingUnlockPending(false);
  }
  const current = audioPlayer.getState();
  if (
    (current.activeClipId === 'briefing' || current.activeClipId === 'greeting') &&
    (current.status === 'playing' || current.status === 'loading')
  ) {
    audioPlayer.stop();
  }
}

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

export async function speakClip(options: SpeakClipOptions): Promise<SpeakClipResult> {
  const store = useRoastStore.getState();
  const trimmed = options.text.trim();
  if (!trimmed) {
    return { played: false, autoplayBlocked: false };
  }

  // Toggle stop if tapping the currently active clip while playing/loading
  const current = audioPlayer.getState();
  if (
    current.activeClipId === options.clipId &&
    (current.status === 'playing' || current.status === 'loading') &&
    !options.forceNewTake
  ) {
    audioPlayer.stop();
    return { played: false, autoplayBlocked: false };
  }

  if (trimmed.length > BULBUL_MAX_CHARS) {
    store.setToast(`Bulbul v4 Pro limit is ${BULBUL_MAX_CHARS} chars (tags included).`);
    return { played: false, autoplayBlocked: false };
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
  // On iOS Safari, MediaSource streaming is unsupported and falls back to response.blob();
  // prefer buffered REST /api/tts WAV directly for reliable container headers & backend disk cache.
  const useStream =
    !options.prebufferedBlob &&
    !isIOSSafariBrowser() &&
    settings.streamingPreferred &&
    Boolean(store.health?.streaming_enabled) &&
    !options.forceNewTake;

  let fetchedBlob: Blob | null = options.prebufferedBlob ?? null;

  try {
    if (options.prebufferedBlob) {
      await audioPlayer.playBlob(options.prebufferedBlob, options.clipId, token);
      if (audioPlayer.isCurrentToken(token)) {
        options.onPlaybackStarted?.();
      }
      return { played: true, autoplayBlocked: false, bufferedBlob: fetchedBlob };
    }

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
        return { played: false, autoplayBlocked: false };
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
      if (audioPlayer.isCurrentToken(token)) {
        options.onPlaybackStarted?.();
      }
      return { played: true, autoplayBlocked: false, bufferedBlob: fetchedBlob };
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
      return { played: false, autoplayBlocked: false };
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

    fetchedBlob = decodeBase64ToAudioBlob(
      res.audio_base64,
      res.content_type || 'audio/wav',
    );
    await audioPlayer.playBlob(fetchedBlob, options.clipId, token);
    if (audioPlayer.isCurrentToken(token)) {
      options.onPlaybackStarted?.();
    }
    return { played: true, autoplayBlocked: false, bufferedBlob: fetchedBlob };
  } catch (err) {
    if (!audioPlayer.isCurrentToken(token)) {
      return { played: false, autoplayBlocked: false };
    }
    audioPlayer.stop();
    if (isAutoplayBlockedError(err)) {
      options.onAutoplayBlocked?.();
      if (!options.silentAutoplayFail) {
        store.setToast('Tap play to unlock audio.');
      }
      return { played: false, autoplayBlocked: true, bufferedBlob: fetchedBlob };
    }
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
    return { played: false, autoplayBlocked: false };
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
  let scriptUi: string;
  if (isGentle) {
    const gentleVariant = pack.roastPreview(task.title, 'gentle');
    scriptToSpeak = selectScriptText(gentleVariant, voiceSettings.nativeScript);
    scriptUi = gentleVariant.ui;
  } else if (nextCount === 1) {
    const calmVariant = pack.calmPreview(task.title, formatDueForSpeech(task.due_at));
    scriptToSpeak = selectScriptText(calmVariant, voiceSettings.nativeScript);
    scriptUi = calmVariant.ui;
  } else {
    const fallbackVariant =
      nextCount >= 3
        ? pack.roastPreview(task.title, task.roast_level)
        : pack.sarcasticNudge(task.title);
    scriptToSpeak = selectScriptText(fallbackVariant, voiceSettings.nativeScript);
    scriptUi = fallbackVariant.ui;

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
      store.recordWriterMeta({
        op: 'roast',
        source: roastRes.source ?? 'sarvam',
        model: roastRes.model,
        fallback_reason: roastRes.fallback_reason ?? null,
        latency_ms: roastRes.latency_ms,
        created_at: new Date().toISOString(),
      });
      if (roastRes.script.trim()) {
        scriptToSpeak = roastRes.script.trim();
        scriptUi =
          (roastRes.script_ui && roastRes.script_ui.trim()) ||
          (voiceSettings.packId === 'tanglish_banter'
            ? fallbackVariant.ui
            : stripBulbulTags(scriptToSpeak));
      }
    } catch (err) {
      const reason =
        err instanceof ApiError
          ? `client_http_${err.status || err.code}`
          : 'client_network_error';
      store.recordWriterMeta({
        op: 'roast',
        source: 'fallback',
        model: 'local-fallback',
        fallback_reason: reason,
        created_at: new Date().toISOString(),
      });
      // Fall back cleanly to voice pack script if writer is temporarily unavailable
    }
  }

  if (nextCount >= 3) {
    store.setCarouselScript(task.id, { tts: scriptToSpeak, ui: scriptUi });
    store.showMomBanner({
      taskId: task.id,
      eyebrow: isGentle ? 'Minder · Gentle check-in' : `Minder · ${nextCount}x snoozed`,
      title: task.title,
      teaser: stripBulbulTags(scriptUi),
      tone: isGentle ? 'gentle' : 'roast',
    });
  }

  void speakClip({
    clipId: nextCount >= 3 ? `card:${task.id}` : `snooze:${task.id}:${nextCount}`,
    text: scriptToSpeak,
    toneMode,
    scenario: `snooze_${nextCount}`,
  });

  return updated;
}

// ---------------------------------------------------------------------------
// Unified 1-Turn Living Roast Card Voice Orchestrator
// ---------------------------------------------------------------------------

type RmsListener = (rms: number) => void;
const rmsListeners = new Set<RmsListener>();

export function subscribeLiveRms(listener: RmsListener): () => void {
  rmsListeners.add(listener);
  return () => {
    rmsListeners.delete(listener);
  };
}

function emitLiveRms(rms: number): void {
  for (const listener of rmsListeners) {
    listener(rms);
  }
}

function buildOffsetMinutesIso(minutes: number): string {
  const now = new Date();
  return formatUtcMsAsLocalIso(
    now.getTime() + minutes * 60_000,
    getLocalTzOffsetMinutes(now),
  );
}

function buildTomorrowMorningIso(): string {
  const now = new Date();
  const tz = getLocalTzOffsetMinutes(now);
  const localNow = utcMsToLocalParts(now.getTime(), tz);
  const tomorrow = addLocalDays(localNow, 1);
  return buildLocalIso(
    {
      year: tomorrow.year,
      month: tomorrow.month,
      day: tomorrow.day,
      hour12: 9,
      minute: 0,
      period: 'AM',
      second: 0,
    },
    tz,
  );
}

let livingSessionSeq = 0;
let activeAbortController: AbortController | null = null;
let activeVadHandle: SilenceRecordingHandle | null = null;
const activeTimers = new Set<number>();

function scheduleLivingTimer(fn: () => void, ms: number): number {
  const id = window.setTimeout(() => {
    activeTimers.delete(id);
    fn();
  }, ms);
  activeTimers.add(id);
  return id;
}

function abortActiveLivingPipeline(): void {
  livingSessionSeq += 1;
  for (const id of activeTimers) {
    window.clearTimeout(id);
  }
  activeTimers.clear();
  if (activeAbortController) {
    activeAbortController.abort();
    activeAbortController = null;
  }
  if (activeVadHandle) {
    activeVadHandle.abort();
    activeVadHandle = null;
  }
  audioPlayer.stop();
  emitLiveRms(0);
}

function waitForAudioEnd(clipId: string, sessionId: number): Promise<void> {
  const snap = audioPlayer.getState();
  if (snap.activeClipId !== clipId || snap.status === 'idle' || snap.status === 'error') {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const unsub = audioPlayer.subscribe((next) => {
      if (
        sessionId !== livingSessionSeq ||
        next.activeClipId !== clipId ||
        next.status === 'idle' ||
        next.status === 'error'
      ) {
        unsub();
        resolve();
      }
    });
  });
}

function resolveRoastLineForTask(task: TaskRecord): {
  text: string;
  toneMode: ToneMode;
  gentle: boolean;
} {
  const store = useRoastStore.getState();
  const voiceSettings = store.voiceSettings;
  const pack = getVoicePack(voiceSettings.packId);
  const gentle =
    task.gentle_mode ||
    task.roast_level === 'gentle' ||
    task.carousel_state === 'gentle' ||
    voiceSettings.packId === 'gentle_only';

  if (gentle) {
    const customScript = store.carouselScripts[task.id]?.tts;
    const gentleText = stripBulbulTags(
      customScript ||
        selectScriptText(pack.carouselReply('gentle'), voiceSettings.nativeScript),
    );
    return {
      text: gentleText,
      toneMode: 'gentle',
      gentle: true,
    };
  }

  // Zero-snooze normal reminder: calm, tag-free voice in the active voice pack
  if (task.snooze_count === 0) {
    const calmScript = stripBulbulTags(
      selectScriptText(
        pack.calmPreview(task.title, formatDueForSpeech(task.due_at)),
        voiceSettings.nativeScript,
      ),
    );
    return {
      text: calmScript,
      toneMode: 'calm',
      gentle: false,
    };
  }

  const toneMode: ToneMode =
    task.snooze_count >= 3 || task.roast_level === 'brutal' ? 'roast' : 'tease';

  const customScript = store.carouselScripts[task.id]?.tts;
  const fallbackScript = selectScriptText(
    pack.roastPreview(task.title, task.roast_level),
    voiceSettings.nativeScript,
  );

  return {
    text: (customScript || fallbackScript).trim(),
    toneMode,
    gentle: false,
  };
}

/**
 * Play or toggle Bulbul spoken audio for an IDLE Phantom Card when the user taps
 * the italic roast copy, without launching the hands-free microphone auto-listen flow.
 */
export async function playCardRoastAudio(
  task: TaskRecord,
): Promise<SpeakClipResult> {
  unlockAudioForGesture();
  useRoastStore.getState().setBriefingUnlockPending(false);
  const { text, toneMode } = resolveRoastLineForTask(task);
  return speakClip({
    clipId: `roast-preview:${task.id}`,
    text,
    toneMode,
    scenario: 'phantom_card_roast_preview',
  });
}

async function runMicCaptureAndReply(taskId: string, sessionId: number): Promise<void> {
  if (sessionId !== livingSessionSeq) {
    return;
  }
  const store = useRoastStore.getState();
  const abortController = new AbortController();
  activeAbortController = abortController;

  let vadResult;
  try {
    const handle = recordUntilSilence({
      onLevel: (rms) => {
        if (sessionId === livingSessionSeq) {
          emitLiveRms(rms);
        }
      },
    });
    activeVadHandle = handle;
    vadResult = await handle.promise;
  } catch {
    if (sessionId !== livingSessionSeq) {
      return;
    }
    activeVadHandle = null;
    emitLiveRms(0);
    store.dispatchLivingCard({ type: 'MIC_UNAVAILABLE' });
    store.setToast('Microphone unavailable — pick a quick action or tap Reply.');
    return;
  }

  activeVadHandle = null;
  emitLiveRms(0);

  if (sessionId !== livingSessionSeq || vadResult.reason === 'aborted') {
    return;
  }

  if (vadResult.reason === 'no_speech' || !vadResult.blob || vadResult.blob.size === 0) {
    store.dispatchLivingCard({ type: 'NO_SPEECH_TIMEOUT' });
    return;
  }

  store.dispatchLivingCard({
    type: vadResult.reason === 'manual' ? 'MANUAL_STOP' : 'SILENCE_STOP',
  });

  let transcript = '';
  try {
    const sttRes = await apiClient.transcribeAudio(
      vadResult.blob,
      {
        filename: vadResult.filename,
        mode: 'codemix',
        include_task_keyterms: true,
      },
      abortController.signal,
    );
    transcript = sttRes.transcript.trim();
  } catch (err) {
    if (sessionId !== livingSessionSeq || abortController.signal.aborted) {
      return;
    }
    store.dispatchLivingCard({ type: 'REPLY_UNCLEAR' });
    store.setToast(
      err instanceof ApiError
        ? `Saaras STT error: ${err.message}`
        : 'Could not transcribe voice reply.',
    );
    return;
  }

  if (sessionId !== livingSessionSeq) {
    return;
  }

  if (!transcript) {
    store.dispatchLivingCard({ type: 'REPLY_UNCLEAR' });
    store.setToast('Did not catch speech — tap Reply or pick an action.');
    return;
  }

  store.dispatchLivingCard({ type: 'TRANSCRIPT_HEARD', heard: transcript });
  await processTranscriptReply(taskId, transcript, sessionId, abortController.signal);
}

async function processTranscriptReply(
  taskId: string,
  transcript: string,
  sessionId: number,
  signal: AbortSignal,
): Promise<void> {
  const store = useRoastStore.getState();
  const voiceSettings = store.voiceSettings;

  let reply;
  try {
    reply = await sendNudgeReply(
      {
        task_id: taskId,
        transcript,
        voice_pack: voiceSettings.packId,
        native_script: voiceSettings.nativeScript,
        reference_iso: getNowLocalIso(),
      },
      signal,
    );
  } catch (err) {
    if (sessionId !== livingSessionSeq || signal.aborted) {
      return;
    }
    store.dispatchLivingCard({ type: 'REPLY_UNCLEAR' });
    store.setToast(
      err instanceof ApiError
        ? `Reply error: ${err.message}`
        : 'Could not route reply.',
    );
    return;
  }

  if (sessionId !== livingSessionSeq) {
    return;
  }

  store.recordWriterMeta({
    op: reply.action === 'gentle' ? 'gentle_closer' : 'nudge',
    source: reply.source ?? 'sarvam',
    model: reply.model ?? 'sarvam-105b-conversations',
    fallback_reason: reply.fallback_reason ?? null,
    created_at: new Date().toISOString(),
  });

  if (reply.action === 'unclear') {
    store.dispatchLivingCard({ type: 'REPLY_UNCLEAR' });
    store.setToast('Could not catch a clear action — tap Reply or pick one.');
    return;
  }

  if (reply.action === 'gentle') {
    if (reply.updated_task) {
      store.syncTaskFromServer(reply.updated_task);
    }
    store.dispatchLivingCard({
      type: 'REPLY_GENTLE',
      closerText: reply.closer_text,
      closerUI: reply.closer_ui || reply.closer_text,
      showHelpline: true,
    });
    void store.loadInsights();

    // Speak calm, tag-free gentle closer (NEVER re-opens mic; card stays open until user closes)
    if (reply.closer_text.trim()) {
      const clipId = `closer:${taskId}`;
      void speakClip({
        clipId,
        text: reply.closer_text,
        toneMode: 'gentle',
        scenario: 'living_card_gentle_closer',
        silentAutoplayFail: true,
      });
    }
    return;
  }

  // Keep `done` card mounted during SPEAKING_CLOSER / CONFIRMED; commit removal on settle/close.
  const isDone = reply.action === 'done';
  if (!isDone && reply.updated_task) {
    store.syncTaskFromServer(reply.updated_task);
    void store.loadInsights();
  }

  const hasCloserAudio = Boolean(reply.closer_text.trim());
  store.dispatchLivingCard({
    type: 'REPLY_RESOLVED',
    action: reply.action,
    verdictLabel: reply.verdict_label,
    closerText: reply.closer_text,
    closerUI: reply.closer_ui || reply.closer_text,
    hasCloserAudio,
    deferredDoneTask: isDone ? reply.updated_task : null,
  });

  if (hasCloserAudio) {
    const clipId = `closer:${taskId}`;
    const speakRes = await speakClip({
      clipId,
      text: reply.closer_text,
      toneMode: 'calm',
      scenario: `living_card_closer_${reply.action}`,
      silentAutoplayFail: true,
    });
    if (sessionId !== livingSessionSeq) {
      return;
    }
    if (speakRes.played) {
      await waitForAudioEnd(clipId, sessionId);
    }
    if (sessionId !== livingSessionSeq) {
      return;
    }
    store.dispatchLivingCard({ type: 'CLOSER_ENDED' });
  }

  // Strict 1-turn invariant: NEVER re-open mic; auto-settle CONFIRMED -> IDLE after 1600ms
  scheduleLivingTimer(() => {
    if (sessionId !== livingSessionSeq) {
      return;
    }
    if (useRoastStore.getState().livingCard.state === 'CONFIRMED') {
      useRoastStore.getState().dispatchLivingCard({ type: 'AUTO_SETTLE' });
    }
  }, 1600);
}

async function runRoastSpeechAndArmMic(
  taskId: string,
  roastText: string,
  toneMode: ToneMode,
  sessionId: number,
  options?: { prebufferedBlob?: Blob | null },
): Promise<void> {
  const clipId = `card:${taskId}`;
  const result = await speakClip({
    clipId,
    text: roastText,
    toneMode,
    scenario: 'living_card_roast',
    silentAutoplayFail: true,
    prebufferedBlob: options?.prebufferedBlob ?? null,
    onPlaybackStarted: () => {
      if (sessionId === livingSessionSeq) {
        useRoastStore.getState().dispatchLivingCard({ type: 'AUDIO_STARTED' });
      }
    },
  });

  if (sessionId !== livingSessionSeq) {
    return;
  }

  if (result.autoplayBlocked) {
    if (result.bufferedBlob) {
      unlockedAudioBlobCache.set(clipId, result.bufferedBlob);
    }
    const store = useRoastStore.getState();
    store.dispatchLivingCard({ type: 'AUTOPLAY_BLOCKED' });
    store.setPendingAudioUnlock({
      taskId,
      clipId,
      text: roastText,
      toneMode,
      gentle: store.livingCard.roastGentle,
    });
    return;
  }

  unlockedAudioBlobCache.delete(clipId);

  if (!result.played) {
    // Real media/network/decode error: route cleanly to MUTED_FALLBACK (never stuck speaking).
    useRoastStore.getState().dispatchLivingCard({ type: 'AUDIO_FAILED' });
    return;
  }

  // Ensure SPEAKING_ROAST is active before awaiting audio end.
  if (useRoastStore.getState().livingCard.state === 'LOADING_ROAST') {
    useRoastStore.getState().dispatchLivingCard({ type: 'AUDIO_STARTED' });
  }

  await waitForAudioEnd(clipId, sessionId);

  if (sessionId !== livingSessionSeq) {
    return;
  }

  const store = useRoastStore.getState();
  const handsFree = store.voiceSettings.handsFreeReply;
  const next = store.dispatchLivingCard({
    type: 'TTS_ENDED',
    handsFreeReply: handsFree,
  });

  if (next.state === 'ARMING_MIC') {
    // 220ms anti-echo guard before opening microphone
    scheduleLivingTimer(() => {
      if (sessionId !== livingSessionSeq) {
        return;
      }
      const armed = useRoastStore.getState().dispatchLivingCard({
        type: 'ARM_COMPLETE',
      });
      if (armed.state === 'LISTENING') {
        void runMicCaptureAndReply(taskId, sessionId);
      }
    }, 220);
  }
}

/**
 * Launch the unified 1-turn Living Roast Card for a task (pinned at 1/N on Today).
 */
export async function launchLivingCard(
  taskId: string,
  options?: { spotlight?: boolean },
): Promise<void> {
  abortActiveLivingPipeline();
  const sessionId = livingSessionSeq;

  const store = useRoastStore.getState();
  store.setBriefingUnlockPending(false);
  store.dismissMomBanner();

  let tasks = store.tasks;
  if (!tasks.some((t) => t.id === taskId)) {
    tasks = await store.loadTasks();
  }
  if (sessionId !== livingSessionSeq) {
    return;
  }

  const task = tasks.find((t) => t.id === taskId);
  if (!task || task.status !== 'open') {
    return;
  }

  const spotlight = Boolean(options?.spotlight);
  store.spotlightNudgeTask(task.id);
  store.clearPendingAudioUnlock();

  const { text, toneMode, gentle } = resolveRoastLineForTask(task);
  store.dispatchLivingCard({
    type: 'START_VOICE',
    taskId: task.id,
    spotlight,
    roastText: text,
    roastTone: toneMode,
    roastGentle: gentle,
  });

  await runRoastSpeechAndArmMic(task.id, text, toneMode, sessionId);
}

/**
 * Resume from AWAITING_AUDIO_UNLOCK inside a direct Safari tap gesture.
 * Synchronously primes HTMLAudioElement before playing the pre-buffered Bulbul clip.
 */
export async function unlockLivingCardAudio(): Promise<void> {
  const store = useRoastStore.getState();
  const lc = store.livingCard;
  if (lc.state !== 'AWAITING_AUDIO_UNLOCK' || !lc.activeTaskId) {
    return;
  }
  const clipId = `card:${lc.activeTaskId}`;
  const cachedBlob = unlockedAudioBlobCache.get(clipId) ?? null;
  unlockedAudioBlobCache.delete(clipId);

  abortActiveLivingPipeline();
  // Synchronously unlock iOS Safari audio inside the direct user gesture BEFORE any await.
  unlockAudioForGesture();

  const sessionId = livingSessionSeq;
  store.clearPendingAudioUnlock();
  store.dispatchLivingCard({ type: 'USER_UNLOCKED_AUDIO' });

  await runRoastSpeechAndArmMic(lc.activeTaskId, lc.roastText, lc.roastTone, sessionId, {
    prebufferedBlob: cachedBlob,
  });
}

/**
 * Stop silence VAD early when user taps the live 13-bar mint waveform capsule.
 */
export function tapWaveformToSend(): void {
  if (activeVadHandle) {
    activeVadHandle.stopEarly();
  }
}

/**
 * Retry microphone listening from MUTED_FALLBACK (1-turn retry via user tap).
 */
export function retryLivingCardMic(taskId: string): void {
  const store = useRoastStore.getState();
  if (store.livingCard.state !== 'MUTED_FALLBACK' || store.livingCard.activeTaskId !== taskId) {
    void launchLivingCard(taskId, { spotlight: store.livingCard.spotlight });
    return;
  }
  abortActiveLivingPipeline();
  const sessionId = livingSessionSeq;
  const next = store.dispatchLivingCard({ type: 'MANUAL_RETRY' });
  if (next.state === 'LISTENING') {
    void runMicCaptureAndReply(taskId, sessionId);
  }
}

/**
 * Route a typed/preset reply directly into the active Living Card (used by Desktop Harness).
 */
export async function submitTextNudgeReply(
  taskId: string,
  transcript: string,
  options?: { spotlight?: boolean },
): Promise<void> {
  const cleaned = transcript.trim();
  if (!cleaned) {
    return;
  }
  abortActiveLivingPipeline();
  const sessionId = livingSessionSeq;
  const store = useRoastStore.getState();
  store.setBriefingUnlockPending(false);
  store.dismissMomBanner();
  store.spotlightNudgeTask(taskId);
  store.dispatchLivingCard({
    type: 'START_TEXT_PROCESSING',
    taskId,
    heard: cleaned,
    spotlight: options?.spotlight,
  });

  const controller = new AbortController();
  activeAbortController = controller;
  await processTranscriptReply(taskId, cleaned, sessionId, controller.signal);
}

/**
 * Global silent escape (Done, +15m, Mute, Move to tomorrow, Close, or backdrop tap).
 * Synchronously aborts fetches, stops audio/mic/timers, resets to IDLE, and persists mutation.
 */
export async function escapeLivingCard(
  taskId: string,
  escapeKind: SilentEscapeKind,
): Promise<void> {
  unlockedAudioBlobCache.delete(`card:${taskId}`);
  abortActiveLivingPipeline();
  const store = useRoastStore.getState();
  store.setBriefingUnlockPending(false);
  const hadDeferredDone =
    store.livingCard.activeTaskId === taskId &&
    Boolean(store.livingCard.deferredDoneTask);

  // Immediately transition to IDLE (also commits deferredDoneTask if present)
  store.dispatchLivingCard({ type: 'SILENT_ESCAPE', escape: escapeKind });
  store.clearPromotedTask(taskId);

  if (escapeKind === 'close') {
    return;
  }

  const task = useRoastStore.getState().tasks.find((t) => t.id === taskId);
  if (!task) {
    return;
  }

  try {
    if (escapeKind === 'done') {
      if (!hadDeferredDone && task.status !== 'done') {
        await store.toggleTaskDone(taskId);
      }
      store.setToast('Marked done.');
      return;
    }

    if (escapeKind === 'snooze15') {
      const nextCount = Math.min(99, task.snooze_count + 1);
      await store.updateTask(taskId, {
        due_at: buildOffsetMinutesIso(15),
        snooze_count: nextCount,
        carousel_state: task.gentle_mode ? 'gentle' : 'ask',
      });
      await store.recordOutcome({
        task_id: taskId,
        event_type: 'snooze',
        action_taken: 'silent_snooze_15m',
        gentle_mode: task.gentle_mode,
        roast_level: task.gentle_mode ? 0 : (Math.min(3, nextCount) as NumericRoastLevel),
      });
      store.setToast('Snoozed +15m.');
      return;
    }

    if (escapeKind === 'mute') {
      await store.updateTask(taskId, {
        carousel_state: 'muted',
      });
      await store.recordOutcome({
        task_id: taskId,
        event_type: 'pause',
        action_taken: 'muted_from_carousel',
        gentle_mode: task.gentle_mode,
        roast_level: 0,
      });
      store.setToast('Muted · moved to list.');
      return;
    }

    if (escapeKind === 'tomorrow') {
      await store.updateTask(taskId, {
        due_at: buildTomorrowMorningIso(),
        carousel_state: task.gentle_mode ? 'gentle' : 'ask',
      });
      await store.recordOutcome({
        task_id: taskId,
        event_type: 'reschedule',
        excuse_bucket: task.gentle_mode ? 'not_okay' : 'busy',
        action_taken: 'moved_to_tomorrow',
        gentle_mode: task.gentle_mode,
        roast_level: 0,
      });
      store.setToast(task.gentle_mode ? 'Moved to tomorrow. Rest tonight.' : 'Moved to tomorrow.');
    }
  } catch {
    store.setToast('Could not update reminder.');
  }
}

/**
 * Open a task from a Web Push cold-launch / deep link onto Today (no blackout scrim).
 */
export async function launchNudgeExperience(taskId: string): Promise<void> {
  suppressBriefingSessionAutoplay();
  await launchLivingCard(taskId, { spotlight: false });
}
