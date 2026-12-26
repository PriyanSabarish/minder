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

function decodeBase64ToBlob(base64: string, contentType: string): Blob {
  const cleaned = base64.replace(/^data:[^;]+;base64,/, '');
  const binary = window.atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: contentType || 'audio/wav' });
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

export class BrowserAudioPlayer {
  private audio: HTMLAudioElement | null = null;
  private objectUrl: string | null = null;
  private activeAbort: AbortController | null = null;
  private playbackToken = 0;
  private snapshot: AudioPlayerSnapshot = {
    status: 'idle',
    activeClipId: null,
    error: null,
  };
  private readonly listeners = new Set<AudioPlayerListener>();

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
    const blob = decodeBase64ToBlob(audioBase64, contentType);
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
      const message = err instanceof Error ? err.message : 'Audio stream playback failed.';
      fail(message);
      throw err;
    }
  }

  /**
   * Trigger a browser download of a base64 audio clip (used by the Phase 3 Harness).
   */
  downloadBase64Audio(audioBase64: string, contentType = 'audio/wav', filename = 'bulbul-clip.wav'): void {
    const blob = decodeBase64ToBlob(audioBase64, contentType);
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
    const audio = new Audio(url);
    audio.preload = 'auto';
    this.audio = audio;
    this.objectUrl = url;

    audio.addEventListener(
      'ended',
      () => {
        if (!this.isCurrentToken(token)) {
          return;
        }
        this.cleanupActiveMedia();
        this.emit({ status: 'idle', activeClipId: null, error: null });
      },
      { once: true },
    );

    audio.addEventListener(
      'error',
      () => {
        if (!this.isCurrentToken(token)) {
          return;
        }
        this.cleanupActiveMedia();
        this.emit({
          status: 'error',
          activeClipId: clipId,
          error: 'Browser could not play audio clip.',
        });
      },
      { once: true },
    );

    try {
      await audio.play();
      if (this.isCurrentToken(token)) {
        this.emit({ status: 'playing', activeClipId: clipId, error: null });
      }
    } catch (err) {
      if (!this.isCurrentToken(token)) {
        return;
      }
      const message = err instanceof Error ? err.message : 'Audio playback was blocked.';
      this.cleanupActiveMedia();
      this.emit({ status: 'error', activeClipId: clipId, error: message });
      throw err;
    }
  }

  private cleanupActiveMedia(): void {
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
