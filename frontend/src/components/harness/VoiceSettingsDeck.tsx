import { useMemo } from 'react';

import { useRoastStore } from '../../core/store';
import {
  BULBUL_PRO_SPEAKER_GROUPS,
  type BulbulProSpeaker,
} from '../../core/types';
import {
  DEFAULT_VOICE_SETTINGS,
  VOICE_PACK_LIST,
  getVoicePack,
} from '../../core/voicePacks';

function formatSigned(value: number): string {
  if (value > 0) {
    return `+${value.toFixed(2)}`;
  }
  return value.toFixed(2);
}

export function VoiceSettingsDeck() {
  const health = useRoastStore((s) => s.health);
  const voiceCatalog = useRoastStore((s) => s.voiceCatalog);
  const voiceSettings = useRoastStore((s) => s.voiceSettings);
  const selectVoicePack = useRoastStore((s) => s.selectVoicePack);
  const updateVoiceSettings = useRoastStore((s) => s.updateVoiceSettings);
  const setToast = useRoastStore((s) => s.setToast);

  const activePack = useMemo(
    () => getVoicePack(voiceSettings.packId),
    [voiceSettings.packId],
  );

  const speakerGroups = useMemo<Array<[string, readonly string[]]>>(() => {
    const source = voiceCatalog?.speaker_groups ?? BULBUL_PRO_SPEAKER_GROUPS;
    return Object.entries(source);
  }, [voiceCatalog]);

  const isLive = Boolean(health?.sarvam_key_configured);
  const streamingAllowed = health ? health.streaming_enabled : true;
  const activeStream = voiceSettings.streamingPreferred && streamingAllowed;

  const prosodyModified =
    Math.abs(voiceSettings.pace - activePack.defaultPace) > 0.001 ||
    Math.abs(voiceSettings.pitch - DEFAULT_VOICE_SETTINGS.pitch) > 0.001 ||
    Math.abs(voiceSettings.loudness - activePack.defaultLoudness) > 0.001;

  const statusLabel = isLive
    ? activeStream
      ? 'Live · STREAM /api/tts/stream'
      : 'Live · REST /api/tts'
    : health
      ? activeStream
        ? 'No Key · STREAM /api/tts/stream'
        : 'No Key · REST /api/tts'
      : 'Backend Offline';

  const statusToneClass = isLive ? ' live' : health ? ' warn' : '';

  return (
    <section className="hcard" aria-label="Bulbul v4 Pro Voice and Settings">
      <div className="hcard-hd">
        <h2>bulbul:v4-pro &middot; Voice &amp; Settings</h2>
        <span
          className={`status-pill${statusToneClass}`}
          data-testid="harness-status-badge"
        >
          <i aria-hidden="true" />
          {statusLabel}
        </span>
      </div>

      {/* 4 Voice Pack quick buttons synced two-way with SettingsView & Today */}
      <div className="seg" role="group" aria-label="Voice Pack">
        {VOICE_PACK_LIST.map((pack) => {
          const selected = voiceSettings.packId === pack.id;
          return (
            <button
              key={pack.id}
              type="button"
              aria-pressed={selected}
              onClick={() => {
                selectVoicePack(pack.id);
                setToast(`Voice pack: ${pack.name}`);
              }}
            >
              {pack.name}
            </button>
          );
        })}
      </div>

      {/* Grouped official bulbul:v4-pro Speaker ID + Transport toggle */}
      <div className="grid2">
        <div className="fld">
          <label htmlFor="harnessSpeakerSelect">
            <span>Speaker ID (v4 Pro)</span>
            <span className="hmeta">{activePack.languageCode}</span>
          </label>
          <select
            id="harnessSpeakerSelect"
            value={voiceSettings.speaker}
            onChange={(e) => {
              const nextSpeaker = e.target.value as BulbulProSpeaker;
              updateVoiceSettings({ speaker: nextSpeaker });
              setToast(`Speaker: ${nextSpeaker}`);
            }}
          >
            {speakerGroups.map(([groupLabel, speakers]) => (
              <optgroup key={groupLabel} label={groupLabel}>
                {speakers.map((spk) => (
                  <option key={spk} value={spk}>
                    {spk}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </div>

        <div className="fld">
          <label id="harnessTransportLabel">
            <span>Transport</span>
            <span className="hmeta">
              {activeStream ? 'audio/mpeg' : 'WAV cached'}
            </span>
          </label>
          <div
            className="transport-seg"
            role="group"
            aria-labelledby="harnessTransportLabel"
          >
            <button
              type="button"
              aria-pressed={!activeStream}
              title="POST /api/tts (cached WAV, request_id, warnings)"
              onClick={() => {
                updateVoiceSettings({ streamingPreferred: false });
                setToast('Transport: REST /api/tts (WAV)');
              }}
            >
              REST
            </button>
            <button
              type="button"
              aria-pressed={activeStream}
              disabled={!streamingAllowed}
              title={
                streamingAllowed
                  ? 'POST /api/tts/stream (audio/mpeg TTFB, x-tts-warnings)'
                  : 'HTTP streaming is disabled in backend config'
              }
              onClick={() => {
                updateVoiceSettings({ streamingPreferred: true });
                setToast('Transport: HTTP Stream /api/tts/stream');
              }}
            >
              HTTP Stream
            </button>
          </div>
          <div className="fld-hint">
            {activeStream
              ? '/api/tts/stream · audio/mpeg TTFB · x-tts-warnings'
              : '/api/tts · cached · request_id · WAV'}
          </div>
        </div>
      </div>

      {/* Real-time prosody sliders synced with store & ttsController */}
      <div className="grid3">
        <div className="fld">
          <label htmlFor="harnessPace">
            <span>Pace</span>
            <output htmlFor="harnessPace">{voiceSettings.pace.toFixed(2)}&times;</output>
          </label>
          <input
            type="range"
            id="harnessPace"
            min="0.50"
            max="2.00"
            step="0.02"
            value={voiceSettings.pace}
            onChange={(e) =>
              updateVoiceSettings({ pace: Number.parseFloat(e.target.value) })
            }
          />
        </div>

        <div className="fld">
          <label htmlFor="harnessPitch">
            <span>Pitch</span>
            <output htmlFor="harnessPitch">
              {formatSigned(voiceSettings.pitch)}
            </output>
          </label>
          <input
            type="range"
            id="harnessPitch"
            min="-0.50"
            max="0.50"
            step="0.05"
            value={voiceSettings.pitch}
            onChange={(e) =>
              updateVoiceSettings({ pitch: Number.parseFloat(e.target.value) })
            }
          />
        </div>

        <div className="fld">
          <label htmlFor="harnessLoudness">
            <span>Loudness</span>
            <output htmlFor="harnessLoudness">
              {voiceSettings.loudness.toFixed(2)}
            </output>
          </label>
          <input
            type="range"
            id="harnessLoudness"
            min="0.10"
            max="2.50"
            step="0.10"
            value={voiceSettings.loudness}
            onChange={(e) =>
              updateVoiceSettings({
                loudness: Number.parseFloat(e.target.value),
              })
            }
          />
        </div>
      </div>

      {prosodyModified ? (
        <div className="prosody-reset-row">
          <button
            type="button"
            className="text-link-btn"
            onClick={() =>
              updateVoiceSettings({
                pace: activePack.defaultPace,
                pitch: DEFAULT_VOICE_SETTINGS.pitch,
                loudness: activePack.defaultLoudness,
              })
            }
          >
            Reset pace / pitch / loudness to pack default ({activePack.defaultPace.toFixed(2)}&times; / 0.00 / {activePack.defaultLoudness.toFixed(2)})
          </button>
        </div>
      ) : null}

      {/* Two switches synced with the phone */}
      <div className="toggle-row">
        <div>
          Native Indic Script (Recommended by Docs)
          <small>
            Sends Devanagari / Tamil script for Hinglish &amp; Tanglish; toggle off
            to A/B test Romanized input
          </small>
        </div>
        <button
          type="button"
          className="ae-tg"
          id="harnessNativeScript"
          role="switch"
          aria-checked={voiceSettings.nativeScript}
          aria-label="Use native Indic script"
          onClick={() =>
            updateVoiceSettings({ nativeScript: !voiceSettings.nativeScript })
          }
        />
      </div>

      <div className="toggle-row">
        <div>
          Auto-switch speaker on &ldquo;Not okay&rdquo;
          <small>
            ON: swaps to <code>{activePack.gentleSpeaker}</code> / warm voice &middot;
            OFF: tests same-speaker emotional pivot
          </small>
        </div>
        <button
          type="button"
          className="ae-tg"
          id="harnessAutoSwapGentle"
          role="switch"
          aria-checked={voiceSettings.autoSwapGentleSpeaker}
          aria-label="Auto-switch speaker on Not okay"
          onClick={() =>
            updateVoiceSettings({
              autoSwapGentleSpeaker: !voiceSettings.autoSwapGentleSpeaker,
            })
          }
        />
      </div>

      <div className="toggle-row">
        <div>
          Hands-Free Auto-Listen
          <small>
            Opens mic 220ms after Living Card roast ends (1-turn silence auto-stop)
          </small>
        </div>
        <button
          type="button"
          className="ae-tg"
          id="harnessHandsFreeReply"
          role="switch"
          aria-checked={voiceSettings.handsFreeReply}
          aria-label="Hands-Free Auto-Listen"
          onClick={() =>
            updateVoiceSettings({
              handsFreeReply: !voiceSettings.handsFreeReply,
            })
          }
        />
      </div>
    </section>
  );
}
