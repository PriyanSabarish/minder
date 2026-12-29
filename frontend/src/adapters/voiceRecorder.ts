/**
 * Browser voice recorder adapter for Saaras v4 (/api/stt).
 * Auto-detects Chrome WebM / Safari MP4 MIME types and enforces a hard
 * 30-second auto-stop matching the Saaras REST API cap.
 */

import { SAARAS_MAX_DURATION_MS } from '../core/types';

export type RecorderStatus = 'idle' | 'requesting' | 'recording' | 'stopping' | 'error';

export interface RecordedAudioResult {
  blob: Blob;
  mimeType: string;
  filename: string;
  durationMs: number;
  autoStopped: boolean;
}

export interface RecorderSnapshot {
  status: RecorderStatus;
  elapsedMs: number;
  remainingMs: number;
  maxDurationMs: number;
  mimeType: string | null;
  error: string | null;
}

export type RecorderListener = (snapshot: RecorderSnapshot) => void;

export interface StartRecordingOptions {
  /** Maximum duration in ms; clamped to SAARAS_MAX_DURATION_MS (30,000 ms). */
  maxDurationMs?: number;
  /** Called if recording completes automatically at the 30-second limit. */
  onAutoStop?: (result: RecordedAudioResult) => void;
}

const MIME_CANDIDATES: ReadonlyArray<{ mimeType: string; ext: string }> = [
  { mimeType: 'audio/webm;codecs=opus', ext: 'webm' },
  { mimeType: 'audio/webm', ext: 'webm' },
  { mimeType: 'audio/mp4;codecs=mp4a.40.2', ext: 'mp4' },
  { mimeType: 'audio/mp4', ext: 'mp4' },
  { mimeType: 'audio/ogg;codecs=opus', ext: 'ogg' },
];

export function isVoiceRecordingSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices?.getUserMedia === 'function' &&
    typeof MediaRecorder !== 'undefined'
  );
}

export function detectBestAudioMimeType(): { mimeType: string; ext: string } {
  if (typeof MediaRecorder !== 'undefined' && typeof MediaRecorder.isTypeSupported === 'function') {
    for (const candidate of MIME_CANDIDATES) {
      if (MediaRecorder.isTypeSupported(candidate.mimeType)) {
        return candidate;
      }
    }
  }
  return { mimeType: 'audio/webm', ext: 'webm' };
}

function stripMimeParameters(mimeType: string): string {
  const base = mimeType.split(';', 1)[0].trim().toLowerCase();
  return base || 'audio/webm';
}

function extensionForMime(mimeType: string, fallbackExt: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes('mp4') || lower.includes('m4a')) {
    return 'mp4';
  }
  if (lower.includes('webm')) {
    return 'webm';
  }
  if (lower.includes('ogg')) {
    return 'ogg';
  }
  if (lower.includes('wav')) {
    return 'wav';
  }
  return fallbackExt;
}

export class BrowserVoiceRecorder {
  private mediaRecorder: MediaRecorder | null = null;
  private mediaStream: MediaStream | null = null;
  private chunks: Blob[] = [];
  private sessionId = 0;
  private startedAt = 0;
  private autoStopTimer: number | null = null;
  private tickTimer: number | null = null;
  private autoStoppedFlag = false;
  private cancelledFlag = false;
  private activeMaxDurationMs = SAARAS_MAX_DURATION_MS;
  private selectedFormat = { mimeType: 'audio/webm', ext: 'webm' };
  private completionPromise: Promise<RecordedAudioResult> | null = null;
  private resolveCompletion: ((result: RecordedAudioResult) => void) | null = null;
  private rejectCompletion: ((err: Error) => void) | null = null;
  private onAutoStopCallback: ((result: RecordedAudioResult) => void) | null = null;

  private snapshot: RecorderSnapshot = {
    status: 'idle',
    elapsedMs: 0,
    remainingMs: SAARAS_MAX_DURATION_MS,
    maxDurationMs: SAARAS_MAX_DURATION_MS,
    mimeType: null,
    error: null,
  };
  private readonly listeners = new Set<RecorderListener>();

  getState(): RecorderSnapshot {
    return this.snapshot;
  }

  subscribe(listener: RecorderListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(next: RecorderSnapshot): void {
    this.snapshot = next;
    for (const listener of this.listeners) {
      listener(next);
    }
  }

  /**
   * Request microphone permission and start recording.
   * Automatically stops at 30 seconds (Saaras REST API cap).
   */
  async start(options?: StartRecordingOptions): Promise<void> {
    if (!isVoiceRecordingSupported()) {
      const err = new Error(
        'Voice recording is not supported in this browser (requires HTTPS + MediaRecorder).',
      );
      this.emit({
        status: 'error',
        elapsedMs: 0,
        remainingMs: SAARAS_MAX_DURATION_MS,
        maxDurationMs: SAARAS_MAX_DURATION_MS,
        mimeType: null,
        error: err.message,
      });
      throw err;
    }

    // Invalidate any in-flight capture and release prior MediaRecorder/MediaStream tracks
    // synchronously so previous audio chunks or async stop events can never bleed into this take.
    this.sessionId += 1;
    const activeSession = this.sessionId;
    const staleRecorder = this.mediaRecorder;
    if (staleRecorder && staleRecorder.state !== 'inactive') {
      try {
        staleRecorder.stop();
      } catch {
        // Ignore stop error on stale recorder.
      }
    }
    this.rejectCompletion?.(new Error('Recording replaced by a new take.'));
    this.resetPromiseHandles();
    this.cleanupResources();

    const maxDurationMs = Math.max(
      1_000,
      Math.min(SAARAS_MAX_DURATION_MS, options?.maxDurationMs ?? SAARAS_MAX_DURATION_MS),
    );
    this.activeMaxDurationMs = maxDurationMs;
    this.onAutoStopCallback = options?.onAutoStop ?? null;
    this.chunks = [];
    this.autoStoppedFlag = false;
    this.cancelledFlag = false;

    this.emit({
      status: 'requesting',
      elapsedMs: 0,
      remainingMs: maxDurationMs,
      maxDurationMs,
      mimeType: null,
      error: null,
    });

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      if (activeSession !== this.sessionId) {
        throw new Error('Recording cancelled.');
      }
      const message =
        err instanceof Error
          ? err.message
          : 'Microphone permission denied or unavailable.';
      this.emit({
        status: 'error',
        elapsedMs: 0,
        remainingMs: maxDurationMs,
        maxDurationMs,
        mimeType: null,
        error: message,
      });
      throw new Error(message);
    }

    // If cancelled or superseded while waiting for mic permission, release tracks immediately.
    if (activeSession !== this.sessionId) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track teardown errors.
        }
      }
      throw new Error('Recording cancelled.');
    }

    this.mediaStream = stream;
    this.selectedFormat = detectBestAudioMimeType();

    let recorder: MediaRecorder;
    try {
      const hasSupportedType =
        typeof MediaRecorder.isTypeSupported === 'function' &&
        MediaRecorder.isTypeSupported(this.selectedFormat.mimeType);
      recorder = hasSupportedType
        ? new MediaRecorder(stream, { mimeType: this.selectedFormat.mimeType })
        : new MediaRecorder(stream);
    } catch {
      // Safari / fallback: let browser pick its default container
      recorder = new MediaRecorder(stream);
    }

    this.mediaRecorder = recorder;
    this.startedAt = Date.now();

    this.completionPromise = new Promise<RecordedAudioResult>((resolve, reject) => {
      this.resolveCompletion = resolve;
      this.rejectCompletion = reject;
    });
    // Prevent unhandled rejection if cancel() or an error occurs before stop() is awaited.
    this.completionPromise.catch(() => {});

    recorder.addEventListener('dataavailable', (event: BlobEvent) => {
      if (activeSession !== this.sessionId) {
        return;
      }
      if (event.data && event.data.size > 0) {
        this.chunks.push(event.data);
      }
    });

    recorder.addEventListener('error', () => {
      if (activeSession !== this.sessionId) {
        return;
      }
      const error = new Error('Microphone recording failed.');
      this.cleanupResources();
      this.emit({
        status: 'error',
        elapsedMs: 0,
        remainingMs: this.activeMaxDurationMs,
        maxDurationMs: this.activeMaxDurationMs,
        mimeType: null,
        error: error.message,
      });
      this.rejectCompletion?.(error);
      this.resetPromiseHandles();
    });

    recorder.addEventListener('stop', () => {
      if (activeSession !== this.sessionId) {
        return;
      }
      const durationMs = Math.min(this.activeMaxDurationMs, Date.now() - this.startedAt);
      const wasAutoStopped = this.autoStoppedFlag;
      const wasCancelled = this.cancelledFlag;
      const rawMime = recorder.mimeType || this.selectedFormat.mimeType || 'audio/webm';
      const cleanMime = stripMimeParameters(rawMime);
      const ext = extensionForMime(cleanMime, this.selectedFormat.ext);
      const blob = new Blob(this.chunks, { type: cleanMime });
      const autoStopCb = this.onAutoStopCallback;

      this.cleanupResources();
      this.emit({
        status: 'idle',
        elapsedMs: 0,
        remainingMs: this.activeMaxDurationMs,
        maxDurationMs: this.activeMaxDurationMs,
        mimeType: cleanMime,
        error: null,
      });

      if (wasCancelled) {
        this.rejectCompletion?.(new Error('Recording cancelled.'));
        this.resetPromiseHandles();
        return;
      }

      const result: RecordedAudioResult = {
        blob,
        mimeType: cleanMime,
        filename: `recording.${ext}`,
        durationMs,
        autoStopped: wasAutoStopped,
      };

      this.resolveCompletion?.(result);
      this.resetPromiseHandles();

      if (wasAutoStopped && autoStopCb) {
        autoStopCb(result);
      }
    });

    recorder.start(250);

    const activeMime = recorder.mimeType || this.selectedFormat.mimeType;
    this.emit({
      status: 'recording',
      elapsedMs: 0,
      remainingMs: maxDurationMs,
      maxDurationMs,
      mimeType: activeMime,
      error: null,
    });

    this.tickTimer = window.setInterval(() => {
      const elapsed = Math.min(maxDurationMs, Date.now() - this.startedAt);
      this.emit({
        status: 'recording',
        elapsedMs: elapsed,
        remainingMs: Math.max(0, maxDurationMs - elapsed),
        maxDurationMs,
        mimeType: activeMime,
        error: null,
      });
    }, 200);

    this.autoStopTimer = window.setTimeout(() => {
      this.autoStoppedFlag = true;
      if (this.mediaRecorder && this.mediaRecorder.state === 'recording') {
        this.emit({
          status: 'stopping',
          elapsedMs: maxDurationMs,
          remainingMs: 0,
          maxDurationMs,
          mimeType: activeMime,
          error: null,
        });
        this.mediaRecorder.stop();
      }
    }, maxDurationMs);
  }

  /**
   * Stop recording manually and return the recorded audio Blob ready for /api/stt.
   */
  async stop(): Promise<RecordedAudioResult> {
    if (!this.mediaRecorder || !this.completionPromise) {
      throw new Error('No active recording to stop.');
    }
    const promise = this.completionPromise;
    if (this.mediaRecorder.state !== 'inactive') {
      this.emit({
        ...this.snapshot,
        status: 'stopping',
      });
      this.mediaRecorder.stop();
    }
    return promise;
  }

  /**
   * Abort recording and release the microphone without returning audio.
   */
  cancel(): void {
    this.sessionId += 1;
    this.cancelledFlag = true;
    const staleRecorder = this.mediaRecorder;
    if (staleRecorder && staleRecorder.state !== 'inactive') {
      try {
        staleRecorder.stop();
      } catch {
        // Ignore stop errors during cancel.
      }
    }
    this.cleanupResources();
    this.rejectCompletion?.(new Error('Recording cancelled.'));
    this.resetPromiseHandles();
    this.emit({
      status: 'idle',
      elapsedMs: 0,
      remainingMs: this.activeMaxDurationMs,
      maxDurationMs: this.activeMaxDurationMs,
      mimeType: null,
      error: null,
    });
  }

  private cleanupResources(): void {
    if (this.autoStopTimer !== null) {
      window.clearTimeout(this.autoStopTimer);
      this.autoStopTimer = null;
    }
    if (this.tickTimer !== null) {
      window.clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.mediaStream) {
      for (const track of this.mediaStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track teardown errors.
        }
      }
      this.mediaStream = null;
    }
    this.mediaRecorder = null;
    this.chunks = [];
    this.onAutoStopCallback = null;
  }

  private resetPromiseHandles(): void {
    this.completionPromise = null;
    this.resolveCompletion = null;
    this.rejectCompletion = null;
  }
}

export const voiceRecorder = new BrowserVoiceRecorder();

// ---------------------------------------------------------------------------
// Hands-Free Web Audio Silence Auto-Stop VAD (Living Card 1-turn reply)
// ---------------------------------------------------------------------------

export type SilenceStopReason =
  | 'silence'
  | 'no_speech'
  | 'max_duration'
  | 'manual'
  | 'aborted';

export interface SilenceRecordingResult {
  blob: Blob | null;
  mimeType: string;
  filename: string;
  durationMs: number;
  speechDetected: boolean;
  reason: SilenceStopReason;
}

export interface RecordUntilSilenceOptions {
  /** Ambient baseline calibration window (ms). Default: 200ms. */
  baselineWindowMs?: number;
  /** Minimum RMS threshold floor. Default: 0.025. */
  minSpeechRms?: number;
  /** Baseline RMS multiplier for speech detection. Default: 2.2. */
  baselineMultiplier?: number;
  /** Continuous silence duration post-speech before auto-stop (ms). Default: 1400ms. */
  silenceHoldMs?: number;
  /** Timeout if no speech is detected (ms). Default: 4000ms. */
  noSpeechTimeoutMs?: number;
  /** Hard maximum recording duration (ms). Default: 7000ms. */
  maxDurationMs?: number;
  /** Live RMS level callback for reactive 13-bar waveform rendering. */
  onLevel?: (rms: number) => void;
}

export interface SilenceRecordingHandle {
  promise: Promise<SilenceRecordingResult>;
  /** User tapped waveform capsule to finish and send immediately. */
  stopEarly: () => void;
  /** Silent escape / cancel: stop mic & AudioContext cleanly without sending. */
  abort: () => void;
}

let activeVadCleanup: (() => void) | null = null;

/**
 * Record microphone audio using Web Audio AnalyserNode silence auto-stop VAD.
 * Reuses BrowserVoiceRecorder's MIME/extension detection (so iOS Safari audio/mp4
 * uploads cleanly to /api/stt) and guarantees fresh chunks + full MediaStream and
 * AudioContext teardown on every run, completion, and abort.
 */
export function recordUntilSilence(
  options: RecordUntilSilenceOptions = {},
): SilenceRecordingHandle {
  // Always tear down any prior VAD run before starting a fresh take
  if (activeVadCleanup) {
    activeVadCleanup();
    activeVadCleanup = null;
  }

  const baselineWindowMs = options.baselineWindowMs ?? 200;
  const minSpeechRms = options.minSpeechRms ?? 0.025;
  const baselineMultiplier = options.baselineMultiplier ?? 2.2;
  const silenceHoldMs = options.silenceHoldMs ?? 1400;
  const noSpeechTimeoutMs = options.noSpeechTimeoutMs ?? 4000;
  const maxDurationMs = options.maxDurationMs ?? 7000;

  let finished = false;
  let stopRequestedReason: SilenceStopReason | null = null;
  let mediaStream: MediaStream | null = null;
  let mediaRecorder: MediaRecorder | null = null;
  let audioCtx: AudioContext | null = null;
  let rafId = 0;
  let hardCapTimer: number | null = null;
  let chunks: Blob[] = [];
  let speechDetected = false;
  let startedAt = performance.now();
  let selectedFormat = { mimeType: 'audio/webm', ext: 'webm' };

  let resolvePromise!: (res: SilenceRecordingResult) => void;
  let rejectPromise!: (err: Error) => void;

  const promise = new Promise<SilenceRecordingResult>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });

  const teardownHardware = () => {
    if (rafId) {
      window.cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (hardCapTimer !== null) {
      window.clearTimeout(hardCapTimer);
      hardCapTimer = null;
    }
    if (audioCtx) {
      try {
        void audioCtx.close().catch(() => {});
      } catch {
        // Ignore AudioContext close errors.
      }
      audioCtx = null;
    }
    if (mediaStream) {
      for (const track of mediaStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track teardown errors.
        }
      }
      mediaStream = null;
    }
  };

  const finishWith = (result: SilenceRecordingResult) => {
    if (finished) {
      return;
    }
    finished = true;
    teardownHardware();
    mediaRecorder = null;
    chunks = [];
    if (activeVadCleanup === abort) {
      activeVadCleanup = null;
    }
    options.onLevel?.(0);
    resolvePromise(result);
  };

  const triggerStop = (reason: SilenceStopReason) => {
    if (finished || stopRequestedReason !== null) {
      return;
    }
    stopRequestedReason = reason;

    if (reason === 'aborted' || reason === 'no_speech') {
      const rec = mediaRecorder;
      if (rec && rec.state !== 'inactive') {
        try {
          rec.stop();
        } catch {
          // Ignore stop errors during abort/no_speech.
        }
      }
      finishWith({
        blob: null,
        mimeType: selectedFormat.mimeType,
        filename: `recording.${selectedFormat.ext}`,
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        speechDetected,
        reason,
      });
      return;
    }

    const rec = mediaRecorder;
    if (rec && rec.state !== 'inactive') {
      try {
        rec.stop();
      } catch {
        finishWith({
          blob: null,
          mimeType: selectedFormat.mimeType,
          filename: `recording.${selectedFormat.ext}`,
          durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
          speechDetected,
          reason,
        });
      }
    } else {
      finishWith({
        blob: null,
        mimeType: selectedFormat.mimeType,
        filename: `recording.${selectedFormat.ext}`,
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        speechDetected,
        reason,
      });
    }
  };

  const stopEarly = () => {
    triggerStop('manual');
  };

  const abort = () => {
    triggerStop('aborted');
  };

  activeVadCleanup = abort;

  void (async () => {
    if (!isVoiceRecordingSupported()) {
      if (!finished) {
        finished = true;
        if (activeVadCleanup === abort) {
          activeVadCleanup = null;
        }
        rejectPromise(
          new Error('Microphone recording is not supported in this browser.'),
        );
      }
      return;
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      if (!finished) {
        finished = true;
        if (activeVadCleanup === abort) {
          activeVadCleanup = null;
        }
        rejectPromise(
          err instanceof Error
            ? err
            : new Error('Microphone permission denied or unavailable.'),
        );
      }
      return;
    }

    if (finished || stopRequestedReason === 'aborted') {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track teardown errors.
        }
      }
      return;
    }

    mediaStream = stream;
    chunks = [];
    selectedFormat = detectBestAudioMimeType();

    let recorder: MediaRecorder;
    try {
      const hasSupportedType =
        typeof MediaRecorder.isTypeSupported === 'function' &&
        MediaRecorder.isTypeSupported(selectedFormat.mimeType);
      recorder = hasSupportedType
        ? new MediaRecorder(stream, { mimeType: selectedFormat.mimeType })
        : new MediaRecorder(stream);
    } catch {
      recorder = new MediaRecorder(stream);
    }
    mediaRecorder = recorder;

    recorder.addEventListener('dataavailable', (event: BlobEvent) => {
      if (finished || stopRequestedReason === 'aborted') {
        return;
      }
      if (event.data && event.data.size > 0) {
        chunks.push(event.data);
      }
    });

    recorder.addEventListener('error', () => {
      if (!finished) {
        finished = true;
        teardownHardware();
        mediaRecorder = null;
        chunks = [];
        if (activeVadCleanup === abort) {
          activeVadCleanup = null;
        }
        rejectPromise(new Error('Microphone recording failed.'));
      }
    });

    recorder.addEventListener('stop', () => {
      if (finished) {
        return;
      }
      const reason = stopRequestedReason ?? 'silence';
      const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
      const rawMime = recorder.mimeType || selectedFormat.mimeType || 'audio/webm';
      const cleanMime = stripMimeParameters(rawMime);
      const ext = extensionForMime(cleanMime, selectedFormat.ext);
      const blob =
        reason === 'aborted' || reason === 'no_speech' || chunks.length === 0
          ? null
          : new Blob(chunks, { type: cleanMime });

      finishWith({
        blob,
        mimeType: cleanMime,
        filename: `recording.${ext}`,
        durationMs,
        speechDetected,
        reason,
      });
    });

    // Start Web Audio AnalyserNode for baseline + RMS silence auto-stop
    const AudioCtxCtor =
      window.AudioContext ??
      (window as Window & { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;

    startedAt = performance.now();
    recorder.start(200);

    hardCapTimer = window.setTimeout(() => {
      triggerStop('max_duration');
    }, maxDurationMs);

    if (!AudioCtxCtor) {
      return;
    }

    try {
      const ctx = new AudioCtxCtor();
      audioCtx = ctx;
      if (ctx.state === 'suspended') {
        await ctx.resume().catch(() => {});
      }
      if (finished) {
        teardownHardware();
        return;
      }
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      const source = ctx.createMediaStreamSource(stream);
      source.connect(analyser);

      const timeDomain = new Uint8Array(analyser.fftSize);
      let baselineSum = 0;
      let baselineSamples = 0;
      let baselineRms = 0;
      let lastSpeechAt = startedAt;

      const sampleLoop = () => {
        if (finished || stopRequestedReason !== null) {
          return;
        }
        analyser.getByteTimeDomainData(timeDomain);
        let sumSq = 0;
        for (let i = 0; i < timeDomain.length; i += 1) {
          const centered = (timeDomain[i] - 128) / 128;
          sumSq += centered * centered;
        }
        const rms = Math.sqrt(sumSq / timeDomain.length);
        options.onLevel?.(rms);

        const now = performance.now();
        const elapsed = now - startedAt;

        if (elapsed < baselineWindowMs) {
          baselineSum += rms;
          baselineSamples += 1;
          baselineRms = baselineSum / Math.max(1, baselineSamples);
        } else {
          const threshold = Math.max(minSpeechRms, baselineRms * baselineMultiplier);
          if (rms >= threshold) {
            speechDetected = true;
            lastSpeechAt = now;
          }

          if (speechDetected && now - lastSpeechAt >= silenceHoldMs) {
            triggerStop('silence');
            return;
          }
          if (!speechDetected && elapsed >= noSpeechTimeoutMs) {
            triggerStop('no_speech');
            return;
          }
          if (elapsed >= maxDurationMs) {
            triggerStop('max_duration');
            return;
          }
        }

        rafId = window.requestAnimationFrame(sampleLoop);
      };

      rafId = window.requestAnimationFrame(sampleLoop);
    } catch {
      // If Web Audio fails to initialize, rely on hardCapTimer or manual waveform tap.
    }
  })();

  return { promise, stopEarly, abort };
}
