import { useCallback, useEffect, useState } from 'react';

import { audioPlayer } from '../../adapters/audioPlayer';
import { ApiError, apiClient } from '../../core/apiClient';
import { useRoastStore } from '../../core/store';
import { lintBulbulScript } from '../../core/tagLinter';
import type { FeedbackVerdict } from '../../core/types';

interface VerdictChip {
  label: string;
  verdict: FeedbackVerdict;
}

const VERDICT_CHIPS: readonly VerdictChip[] = [
  { label: 'Tag performed well', verdict: 'nailed_it' },
  { label: 'Emotion weak/faded', verdict: 'weak_emotion' },
  { label: 'Clean gentle pivot', verdict: 'nailed_it' },
  { label: 'Script/pronunciation slip', verdict: 'pronunciation_issue' },
];

export function FeedbackLog() {
  const lastClip = useRoastStore((s) => s.lastClip);
  const lastWriterMeta = useRoastStore((s) => s.lastWriterMeta);
  const voiceSettings = useRoastStore((s) => s.voiceSettings);
  const feedbackEntries = useRoastStore((s) => s.feedbackEntries);
  const loadFeedback = useRoastStore((s) => s.loadFeedback);
  const submitFeedback = useRoastStore((s) => s.submitFeedback);
  const setToast = useRoastStore((s) => s.setToast);

  const [selectedChip, setSelectedChip] = useState<VerdictChip>(VERDICT_CHIPS[0]);
  const [note, setNote] = useState<string>('');
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [exporting, setExporting] = useState<boolean>(false);

  // Hydrate scrollable feedback log from SQLite on mount
  useEffect(() => {
    void loadFeedback();
  }, [loadFeedback]);

  const handleDownloadLastClip = useCallback(() => {
    if (!lastClip?.audio_base64) {
      return;
    }
    const safeReq = (lastClip.request_id || 'clip').replace(/[^A-Za-z0-9_-]/g, '');
    const ext = lastClip.content_type?.includes('mpeg') ? 'mp3' : 'wav';
    const filename = `bulbul-${lastClip.speaker}-take${lastClip.take_number}-${safeReq.slice(0, 12)}.${ext}`;
    audioPlayer.downloadBase64Audio(
      lastClip.audio_base64,
      lastClip.content_type || 'audio/wav',
      filename,
    );
  }, [lastClip]);

  const handleLogFeedback = useCallback(async () => {
    if (!lastClip) {
      setToast('Play a clip first to log feedback.');
      return;
    }
    if (submitting) {
      return;
    }

    const lint = lintBulbulScript(lastClip.script);
    const pace = lastClip.pace ?? voiceSettings.pace;
    const pitch = lastClip.pitch ?? voiceSettings.pitch;
    const loudness = lastClip.loudness ?? voiceSettings.loudness;
    const trimmedNote = note.trim();
    const prosodySummary = `pace=${pace.toFixed(2)}, pitch=${pitch.toFixed(2)}, loudness=${loudness.toFixed(2)}`;
    const combinedNotes = trimmedNote
      ? `[${selectedChip.label}] (${prosodySummary}) — ${trimmedNote}`
      : `[${selectedChip.label}] (${prosodySummary})`;

    setSubmitting(true);
    try {
      await submitFeedback({
        request_id: lastClip.request_id || 'unknown',
        speaker: lastClip.speaker,
        language_code: lastClip.language_code,
        script: lastClip.script.slice(0, 500),
        tags_used: [...lint.emotion_tags_found, ...lint.sound_tags_found],
        verdict: selectedChip.verdict,
        take_number: Math.min(10, Math.max(1, lastClip.take_number)),
        latency_ms: Math.max(0, lastClip.latency_ms),
        warnings: lastClip.warnings,
        notes: combinedNotes.slice(0, 1000),
        scenario: lastClip.scenario ?? 'sandbox',
      });
      setNote('');
      setToast('Feedback logged to SQLite with request_id.');
    } catch (err) {
      if (err instanceof ApiError) {
        setToast(`Feedback error (${err.status || err.code}): ${err.message}`);
      } else {
        setToast(
          err instanceof Error
            ? `Feedback error: ${err.message}`
            : 'Could not save feedback.',
        );
      }
    } finally {
      setSubmitting(false);
    }
  }, [
    lastClip,
    note,
    selectedChip,
    submitFeedback,
    submitting,
    setToast,
    voiceSettings.loudness,
    voiceSettings.pace,
    voiceSettings.pitch,
  ]);

  const handleExportMarkdown = useCallback(async () => {
    if (exporting) {
      return;
    }
    setExporting(true);
    try {
      const md = await apiClient.exportFeedbackMarkdown();
      audioPlayer.downloadTextFile(
        md,
        'BULBUL_V4_PRO_FEEDBACK.md',
        'text/markdown;charset=utf-8',
      );
      setToast('Exported BULBUL_V4_PRO_FEEDBACK.md');
    } catch (err) {
      setToast(
        err instanceof Error
          ? `Export error: ${err.message}`
          : 'Could not export Markdown feedback.',
      );
    } finally {
      setExporting(false);
    }
  }, [exporting, setToast]);

  return (
    <section
      className="hcard"
      aria-label="Active Clip Telemetry and Beta Feedback Log"
      data-testid="feedback-log-card"
    >
      <div className="hcard-hd">
        <h2>Telemetry &amp; Beta Feedback Log</h2>
        <div className="tel-hd-actions">
          {lastClip?.audio_base64 ? (
            <button
              type="button"
              className="ghost mini"
              onClick={handleDownloadLastClip}
            >
              Download .wav
            </button>
          ) : null}
          <button
            type="button"
            className="ghost mini"
            disabled={exporting}
            onClick={() => void handleExportMarkdown()}
            data-testid="btn-export-feedback"
          >
            {exporting ? 'Exporting…' : `Export .md (${feedbackEntries.length})`}
          </button>
        </div>
      </div>

      {/* 4-column Active Clip Telemetry Readout */}
      <div className="tel-grid">
        <div className="tel">
          <span>{lastClip?.streamed ? 'TTFB' : 'Latency'}</span>
          <strong>
            {lastClip ? `${Math.round(lastClip.latency_ms)} ms` : '-- ms'}
          </strong>
        </div>
        <div className="tel">
          <span>Take #</span>
          <strong>{lastClip ? `#${lastClip.take_number}` : '--'}</strong>
        </div>
        <div className="tel">
          <span>Mode</span>
          <strong>
            {lastClip
              ? lastClip.streamed
                ? 'STREAM'
                : lastClip.cached
                  ? 'CACHED'
                  : 'LIVE'
              : 'IDLE'}
          </strong>
        </div>
        <div className="tel">
          <span>Warnings</span>
          <strong
            style={{
              color:
                lastClip && lastClip.warnings.length > 0 ? '#F5B041' : '#F2F2F2',
            }}
          >
            {lastClip ? lastClip.warnings.length : 0}
          </strong>
        </div>
      </div>

      {/* Compact Writer Routing Pill (Desktop Harness Only) */}
      {lastWriterMeta ? (
        <div
          className="writer-source-row"
          data-testid="writer-source-telemetry"
        >
          <span className={`writer-pill ${lastWriterMeta.source}`}>
            {lastWriterMeta.source.toUpperCase()}
          </span>
          <span className="writer-model" title={lastWriterMeta.model}>
            {lastWriterMeta.op} &middot; {lastWriterMeta.model}
          </span>
          {lastWriterMeta.fallback_reason ? (
            <span
              className="writer-reason"
              title={`Fallback reason: ${lastWriterMeta.fallback_reason}`}
            >
              {lastWriterMeta.fallback_reason}
            </span>
          ) : null}
        </div>
      ) : null}

      {/* Monospace Clip Metadata & Warnings Banner */}
      {lastClip ? (
        <>
          <div className="clip-box">
            <div className="clip-code">{lastClip.script}</div>
            <div className="clip-meta">
              <span>
                {lastClip.speaker} ({lastClip.language_code})
              </span>
              <span title={lastClip.request_id}>req: {lastClip.request_id}</span>
              <span>
                {lastClip.streamed
                  ? 'stream · audio/mpeg'
                  : lastClip.cached
                    ? 'cached · wav'
                    : 'live · wav'}
              </span>
            </div>
          </div>
          {lastClip.warnings.length > 0 ? (
            <div className="warn-banner" role="alert">
              warnings: {lastClip.warnings.join(' | ')}
            </div>
          ) : null}
        </>
      ) : (
        <p className="hplaceholder-copy" style={{ marginTop: 10 }}>
          Play any clip, audition 3 takes, or run a preset to inspect{' '}
          <code>bulbul:v4-pro</code> telemetry, <code>request_id</code>, and{' '}
          <code>warnings</code> before logging feedback.
        </p>
      )}

      {/* Quick Verdict Tag Chips */}
      <div
        className="seg"
        style={{ marginTop: 10 }}
        role="group"
        aria-label="Beta feedback verdict"
      >
        {VERDICT_CHIPS.map((chip) => (
          <button
            key={chip.label}
            type="button"
            aria-pressed={selectedChip.label === chip.label}
            onClick={() => setSelectedChip(chip)}
          >
            {chip.label}
          </button>
        ))}
      </div>

      {/* Note Input + Log Button */}
      <div className="quick-exc">
        <input
          type="text"
          id="harnessFeedbackNote"
          value={note}
          disabled={submitting}
          placeholder="Notes for Sarvam team (captures request_id, prosody & warnings)..."
          aria-label="Beta tester note"
          onChange={(e) => setNote(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void handleLogFeedback();
            }
          }}
        />
        <button
          type="button"
          disabled={submitting || !lastClip}
          title={
            lastClip
              ? 'Persist clip evaluation to SQLite'
              : 'Play a clip first to enable logging'
          }
          onClick={() => void handleLogFeedback()}
          data-testid="btn-log-feedback"
        >
          {submitting ? '…' : 'Log'}
        </button>
      </div>

      {/* Scrollable SQLite-Hydrated Feedback List */}
      {feedbackEntries.length > 0 ? (
        <div
          className="fb-list"
          role="list"
          aria-label="Logged feedback entries"
          data-testid="feedback-entries-list"
        >
          {feedbackEntries.map((entry) => (
            <div key={entry.id} className="fb-item" role="listitem">
              <b>{entry.verdict}</b> &middot; {entry.speaker} ({entry.language_code})
              &middot; take #{entry.take_number}
              {typeof entry.latency_ms === 'number'
                ? ` (${Math.round(entry.latency_ms)}ms)`
                : ''}
              <small>
                req: {entry.request_id} | {entry.script.slice(0, 68)}
                {entry.script.length > 68 ? '…' : ''}
                {entry.notes ? ` — ${entry.notes}` : ''}
              </small>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}
