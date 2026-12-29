/**
 * Browser audio playback adapter for Bulbul v4 Pro.
 * Supports base64 WAV/audio (/api/tts) and streaming audio/mpeg (/api/tts/stream),
 * cancels overlapping playback cleanly, and reports loading/playing/idle/error state.
 */

import type {
  AudioPlaybackStatus,
  TTSResponse,
  TTSStreamResult,
} from '../core/types';

export interface AudioPlayerSnapshot {
  status: AudioPlaybackStatus;
  activeClipId: string | null;
  error: string | null;
}

export type AudioPlayerListener = (snapshot: AudioPlayerSnapshot) => void;

// Valid 44-byte silent PCM WAV (1 sample, 8kHz mono) used to prime HTMLAudioElement
// synchronously inside a user tap gesture on iOS Safari before awaiting /api/tts.
const SILENT_WAV_DATA_URI =
  'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';

// Watchdog timeout started ONLY after audio.play() is invoked on an already-buffered blob.
const PLAYBACK_START_WATCHDOG_MS = 1800;

export function decodeBase64ToAudioBlob(base64: string, contentType: string): Blob {
  const cleaned = base64.replace(/^data:[^;]+;base64,/, '');
  const binary = window.atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: contentType || 'audio/wav' });
}

export function isIOSSafariBrowser(): boolean {
  if (typeof navigator === 'undefined') {
    return false;
  }
  const ua = navigator.userAgent || '';
  const isIOS =
    /iPad|iPhone|iPod/i.test(ua) ||
    (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints ?? 0) > 1);
  return isIOS;
}

function normalizeMimeType(contentType: string): string {
  return contentType.split(';')[0].trim().toLowerCase() || 'audio/mpeg';
}

function waitForBufferUpdate(buffer: SourceBuffer, signal: AbortSignal): Promise<void> {
  if (!buffer.updating) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const onDone = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error('Audio stream SourceBuffer error.'));
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException('Playback aborted', 'AbortError'));
    };
    const cleanup = () => {
      buffer.removeEventListener('updateend', onDone);
      buffer.removeEventListener('error', onError);
      signal.removeEventListener('abort', onAbort);
    };
    buffer.addEventListener('updateend', onDone, { once: true });
    buffer.addEventListener('error', onError, { once: true });
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function isAutoplayBlockedError(err: unknown): boolean {
  if (!err) {
    return false;
  }
  if (typeof DOMException !== 'undefined' && err instanceof DOMException) {
    return err.name === 'NotAllowedError';
  }
  if (typeof err === 'object' && 'name' in err && (err as { name?: unknown }).name === 'NotAllowedError') {
    return true;
  }
  if (err instanceof Error) {
    return /notallowederror|didn't interact|autoplay|play\(\) failed/i.test(err.message);
  }
  return false;
}

export class BrowserAudioPlayer {
  private audio: HTMLAudioElement | null = null;
  private gestureAudio: HTMLAudioElement | null = null;
  private audioEventAbort: AbortController | null = null;
  private objectUrl: string | null = null;
  private activeAbort: AbortController | null = null;
  private playbackToken = 0;
  private snapshot: AudioPlayerSnapshot = {
    status: 'idle',
    activeClipId: null,
    error: null,
  };
  private readonly listeners = new Set<AudioPlayerListener>();

  /**
   * Synchronously prime an HTMLAudioElement inside a direct user tap/click gesture
   * so iOS Safari allows subsequent async play() after awaiting POST /api/tts.
   */
  unlockForGesture(): void {
    if (typeof Audio === 'undefined') {
      return;
    }
    try {
      const el = this.gestureAudio ?? new Audio();
      el.preload = 'auto';
      el.setAttribute('playsinline', '');
      this.gestureAudio = el;

      // Only prime with silent WAV if this element is not actively playing a clip
      if (this.audio !== el || el.paused) {
        el.muted = true;
        el.src = SILENT_WAV_DATA_URI;
        const playPromise = el.play();
        if (playPromise && typeof playPromise.then === 'function') {
          void playPromise
            .then(() => {
              if (this.audio !== el) {
                el.pause();
                el.currentTime = 0;
              }
            })
            .catch(() => {
              // Non-fatal: browser will still attempt normal playback on play().
            });
        }
      }
    } catch {
      // Ignore audio unlock errors in restricted environments.
    }
  }

  getState(): AudioPlayerSnapshot {
    return this.snapshot;
  }

  subscribe(listener: AudioPlayerListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(next: AudioPlayerSnapshot): void {
    this.snapshot = next;
    for (const listener of this.listeners) {
      listener(next);
    }
  }

  /**
   * Mark a clip as loading before the backend TTS request completes.
   * Cancels any currently playing audio so overlapping clips never occur.
   */
  beginLoading(clipId: string): number {
    this.cleanupActiveMedia();
    this.playbackToken += 1;
    this.emit({ status: 'loading', activeClipId: clipId, error: null });
    return this.playbackToken;
  }

  isCurrentToken(token: number): boolean {
    return token === this.playbackToken;
  }

  /**
   * Cancel any active playback or in-flight stream and reset state to idle.
   */
  stop(): void {
    this.playbackToken += 1;
    this.cleanupActiveMedia();
    if (this.snapshot.status !== 'idle' || this.snapshot.activeClipId !== null) {
      this.emit({ status: 'idle', activeClipId: null, error: null });
    }
  }

  dispose(): void {
    this.stop();
    this.listeners.clear();
  }

  /**
   * Play a base64-encoded audio clip (e.g. WAV from POST /api/tts).
   */
  async playBase64(
    audioBase64: string,
    contentType = 'audio/wav',
    clipId = 'clip',
    expectedToken?: number,
  ): Promise<void> {
    if (expectedToken !== undefined && !this.isCurrentToken(expectedToken)) {
      return;
    }

    const token = expectedToken ?? this.beginLoading(clipId);
    const blob = decodeBase64ToAudioBlob(audioBase64, contentType);
    await this.playBlobInternal(blob, clipId, token);
  }

  /**
   * Play an already-buffered Blob directly (used when resuming after AWAITING_AUDIO_UNLOCK
   * inside a direct user tap gesture with zero network delay).
   */
  async playBlob(
    blob: Blob,
    clipId = 'clip',
    expectedToken?: number,
  ): Promise<void> {
    if (expectedToken !== undefined && !this.isCurrentToken(expectedToken)) {
      return;
    }
    const token = expectedToken ?? this.beginLoading(clipId);
    await this.playBlobInternal(blob, clipId, token);
  }

  /**
   * Convenience wrapper for playing a TTSResponse directly.
   */
  async playTtsResponse(
    response: TTSResponse,
    clipId = response.request_id || 'tts',
    expectedToken?: number,
  ): Promise<void> {
    await this.playBase64(
      response.audio_base64,
      response.content_type || 'audio/wav',
      clipId,
      expectedToken,
    );
  }

  /**
   * Play a streaming audio response from POST /api/tts/stream (audio/mpeg).
   * Uses MediaSource progressive playback when supported; falls back cleanly to Blob URL.
   */
  async playStream(
    streamResult: TTSStreamResult,
    clipId = 'stream',
    expectedToken?: number,
  ): Promise<void> {
    if (expectedToken !== undefined && !this.isCurrentToken(expectedToken)) {
      void streamResult.stream?.cancel().catch(() => {});
      return;
    }

    const token = expectedToken ?? this.beginLoading(clipId);
    const mime = normalizeMimeType(streamResult.contentType);
    const canUseMediaSource =
      typeof MediaSource !== 'undefined' &&
      typeof MediaSource.isTypeSupported === 'function' &&
      MediaSource.isTypeSupported(mime) &&
      streamResult.stream !== null;

    if (!canUseMediaSource) {
      try {
        const blob = await streamResult.response.blob();
        if (!this.isCurrentToken(token)) {
          return;
        }
        await this.playBlobInternal(blob, clipId, token);
      } catch (err) {
        if (!this.isCurrentToken(token)) {
          return;
        }
        const message = err instanceof Error ? err.message : 'Failed to decode audio stream.';
        this.cleanupActiveMedia();
        this.emit({ status: 'error', activeClipId: clipId, error: message });
        throw err;
      }
      return;
    }

    const abortController = new AbortController();
    this.activeAbort = abortController;
    const mediaSource = new MediaSource();
    const url = URL.createObjectURL(mediaSource);
    const audio = new Audio();
    audio.preload = 'auto';
    audio.src = url;
    this.audio = audio;
    this.objectUrl = url;

    const finalize = () => {
      if (!this.isCurrentToken(token)) {
        return;
      }
      this.cleanupActiveMedia();
      this.emit({ status: 'idle', activeClipId: null, error: null });
    };

    const fail = (message: string) => {
      if (!this.isCurrentToken(token)) {
        return;
      }
      this.cleanupActiveMedia();
      this.emit({ status: 'error', activeClipId: clipId, error: message });
    };

    audio.addEventListener('ended', finalize, { once: true });
    audio.addEventListener(
      'error',
      () => fail('Streaming audio playback failed.'),
      { once: true },
    );

    const reader = streamResult.stream!.getReader();
    abortController.signal.addEventListener(
      'abort',
      () => {
        void reader.cancel().catch(() => {});
      },
      { once: true },
    );

    try {
      await new Promise<void>((resolve, reject) => {
        const onOpen = () => {
          cleanup();
          resolve();
        };
        const onAbort = () => {
          cleanup();
          reject(new DOMException('Playback aborted', 'AbortError'));
        };
        const cleanup = () => {
          mediaSource.removeEventListener('sourceopen', onOpen);
          abortController.signal.removeEventListener('abort', onAbort);
        };
        if (mediaSource.readyState === 'open') {
          resolve();
          return;
        }
        mediaSource.addEventListener('sourceopen', onOpen, { once: true });
        abortController.signal.addEventListener('abort', onAbort, { once: true });
      });

      if (!this.isCurrentToken(token)) {
        void reader.cancel().catch(() => {});
        return;
      }

      const sourceBuffer = mediaSource.addSourceBuffer(mime);
      let playbackStarted = false;

      while (true) {
        const { done, value } = await reader.read();
        if (!this.isCurrentToken(token)) {
          return;
        }
        if (done) {
          break;
        }
        if (!value || value.byteLength === 0) {
          continue;
        }

        await waitForBufferUpdate(sourceBuffer, abortController.signal);
        if (!this.isCurrentToken(token)) {
          return;
        }
        const chunk = new Uint8Array(value.byteLength);
        chunk.set(value);
        sourceBuffer.appendBuffer(chunk);
        await waitForBufferUpdate(sourceBuffer, abortController.signal);

        if (!playbackStarted && this.isCurrentToken(token)) {
          playbackStarted = true;
          await audio.play();
          if (this.isCurrentToken(token)) {
            this.emit({ status: 'playing', activeClipId: clipId, error: null });
          }
        }
      }

      if (mediaSource.readyState === 'open') {
        await waitForBufferUpdate(sourceBuffer, abortController.signal);
        if (mediaSource.readyState === 'open') {
          mediaSource.endOfStream();
        }
      }

      if (!playbackStarted && this.isCurrentToken(token)) {
        finalize();
      }
    } catch (err) {
      if (!this.isCurrentToken(token) || (err instanceof DOMException && err.name === 'AbortError')) {
        return;
      }
      if (isAutoplayBlockedError(err)) {
        this.cleanupActiveMedia();
        this.emit({ status: 'idle', activeClipId: null, error: null });
        throw err;
      }
      const message = err instanceof Error ? err.message : 'Audio stream playback failed.';
      fail(message);
      throw err;
    }
  }

  /**
   * Trigger a browser download of a base64 audio clip (used by the Phase 3 Harness).
   */
  downloadBase64Audio(audioBase64: string, contentType = 'audio/wav', filename = 'bulbul-clip.wav'): void {
    const blob = decodeBase64ToAudioBlob(audioBase64, contentType);
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /**
   * Trigger a browser download of a UTF-8 text/Markdown file (e.g. BULBUL_V4_PRO_FEEDBACK.md).
   */
  downloadTextFile(
    content: string,
    filename: string,
    mimeType = 'text/markdown;charset=utf-8',
  ): void {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  private async playBlobInternal(blob: Blob, clipId: string, token: number): Promise<void> {
    this.cleanupActiveMedia();
    if (!this.isCurrentToken(token)) {
      return;
    }

    const url = URL.createObjectURL(blob);
    const audio = this.gestureAudio ?? new Audio();
    const eventAbort = new AbortController();
    this.audioEventAbort = eventAbort;
    audio.muted = false;
    audio.volume = 1;
    audio.preload = 'auto';
    audio.setAttribute('playsinline', '');
    audio.src = url;
    audio.load();
    this.audio = audio;
    this.objectUrl = url;

    let started = false;
    let watchdogTimer: number | null = null;

    const clearWatchdog = () => {
      if (watchdogTimer !== null) {
        window.clearTimeout(watchdogTimer);
        watchdogTimer = null;
      }
    };

    let resolveStart!: () => void;
    let rejectStart!: (err: unknown) => void;
    const startConfirmed = new Promise<void>((resolve, reject) => {
      resolveStart = resolve;
      rejectStart = reject;
    });

    const confirmStarted = () => {
      if (started || !this.isCurrentToken(token)) {
        return;
      }
      started = true;
      clearWatchdog();
      this.emit({ status: 'playing', activeClipId: clipId, error: null });
      resolveStart();
    };

    eventAbort.signal.addEventListener(
      'abort',
      () => {
        clearWatchdog();
        if (!started) {
          rejectStart(new DOMException('Playback aborted', 'AbortError'));
        }
      },
      { once: true },
    );

    const onProgressCheck = () => {
      if (!this.isCurrentToken(token) || started) {
        return;
      }
      if (!audio.paused && audio.currentTime > 0) {
        confirmStarted();
      }
    };

    audio.addEventListener('timeupdate', onProgressCheck, {
      signal: eventAbort.signal,
    });
    audio.addEventListener('playing', onProgressCheck, {
      signal: eventAbort.signal,
    });

    audio.addEventListener(
      'ended',
      () => {
        clearWatchdog();
        if (!this.isCurrentToken(token)) {
          return;
        }
        if (!started) {
          // Very short clip finished before timeupdate fired; treat as played.
          started = true;
          this.emit({ status: 'playing', activeClipId: clipId, error: null });
          resolveStart();
        }
        this.cleanupActiveMedia();
        this.emit({ status: 'idle', activeClipId: null, error: null });
      },
      { once: true, signal: eventAbort.signal },
    );

    audio.addEventListener(
      'pause',
      () => {
        if (!this.isCurrentToken(token) || !started || audio.ended) {
          return;
        }
        // OS audio interruption paused playback mid-clip: settle cleanly so callers never hang.
        this.cleanupActiveMedia();
        this.emit({ status: 'idle', activeClipId: null, error: null });
      },
      { signal: eventAbort.signal },
    );

    audio.addEventListener(
      'error',
      () => {
        clearWatchdog();
        if (!this.isCurrentToken(token)) {
          return;
        }
        const mediaErr = new Error('Browser could not decode or play audio clip.');
        if (!started) {
          rejectStart(mediaErr);
        }
        this.cleanupActiveMedia();
        this.emit({
          status: 'error',
          activeClipId: clipId,
          error: mediaErr.message,
        });
      },
      { once: true, signal: eventAbort.signal },
    );

    try {
      // Start unstarted-playback watchdog ONLY once play() is invoked on the buffered blob.
      watchdogTimer = window.setTimeout(() => {
        watchdogTimer = null;
        if (!this.isCurrentToken(token) || started) {
          return;
        }
        if (!audio.paused && audio.currentTime > 0) {
          confirmStarted();
          return;
        }
        // Stalled / paused at currentTime === 0 on iOS autoplay: tear down to clear Dynamic Island.
        rejectStart(
          new DOMException(
            'Audio playback did not start (autoplay blocked or suspended).',
            'NotAllowedError',
          ),
        );
      }, PLAYBACK_START_WATCHDOG_MS);

      const playPromise = audio.play();
      if (playPromise && typeof playPromise.then === 'function') {
        playPromise.catch((err) => {
          clearWatchdog();
          if (!started) {
            rejectStart(err);
          }
        });
      }

      await startConfirmed;
    } catch (err) {
      clearWatchdog();
      if (
        !this.isCurrentToken(token) ||
        (err instanceof DOMException && err.name === 'AbortError')
      ) {
        return;
      }
      if (isAutoplayBlockedError(err)) {
        this.cleanupActiveMedia();
        this.emit({ status: 'idle', activeClipId: null, error: null });
        throw err;
      }
      const message = err instanceof Error ? err.message : 'Audio playback failed.';
      this.cleanupActiveMedia();
      this.emit({ status: 'error', activeClipId: clipId, error: message });
      throw err;
    }
  }

  private cleanupActiveMedia(): void {
    if (this.audioEventAbort) {
      this.audioEventAbort.abort();
      this.audioEventAbort = null;
    }
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
    if (this.audio) {
      try {
        this.audio.pause();
        this.audio.removeAttribute('src');
        this.audio.load();
      } catch {
        // Ignore teardown errors.
      }
      this.audio = null;
    }
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
  }
}

export const audioPlayer = new BrowserAudioPlayer();
