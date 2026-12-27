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
