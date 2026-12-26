import { useMemo } from 'react';

import { useRoastStore } from '../../core/store';
import {
  BULBUL_PRO_SPEAKER_GROUPS,
  type BulbulProSpeaker,
  type RoastLevelName,
} from '../../core/types';
import { VOICE_PACK_LIST } from '../../core/voicePacks';

interface SettingsViewProps {
  active: boolean;
}

const DEFAULT_ROAST_OPTIONS: ReadonlyArray<{ id: RoastLevelName; label: string }> = [
  { id: 'gentle', label: 'Gentle' },
  { id: 'medium', label: 'Med' },
  { id: 'brutal', label: 'Brutal' },
];

export function SettingsView({ active }: SettingsViewProps) {
  const voiceSettings = useRoastStore((s) => s.voiceSettings);
  const voiceCatalog = useRoastStore((s) => s.voiceCatalog);
  const selectVoicePack = useRoastStore((s) => s.selectVoicePack);
  const updateVoiceSettings = useRoastStore((s) => s.updateVoiceSettings);
  const setToast = useRoastStore((s) => s.setToast);

  const speakerGroups = useMemo<Array<[string, readonly string[]]>>(() => {
    const source = voiceCatalog?.speaker_groups ?? BULBUL_PRO_SPEAKER_GROUPS;
    return Object.entries(source);
  }, [voiceCatalog]);

  return (
    <section
      className={`view${active ? '' : ' right'}`}
      aria-label="Settings"
      aria-hidden={!active}
    >
      <div className="scroll">
        <div className="lab">bulbul:v4-pro</div>
        <h2 className="ins-h" style={{ marginTop: 4 }}>
          Voice Packs
        </h2>
        <p style={{ margin: '6px 0 0', fontSize: 13, color: '#8C8C8C' }}>
          Selects persona, native script rules, and verified Bulbul v4 Pro speaker ID.
        </p>

        <div className="set-list" role="group" aria-label="Voice packs">
          {VOICE_PACK_LIST.map((pack) => {
            const selected = voiceSettings.packId === pack.id;
            return (
              <button
                key={pack.id}
                type="button"
                className="pack-card"
                aria-pressed={selected}
                onClick={() => {
                  selectVoicePack(pack.id);
                  setToast(`Voice pack: ${pack.name}`);
                }}
              >
                <div className="ptop">
                  <b>{pack.name}</b>
                  <span className="ptag">{pack.primarySpeaker}</span>
                </div>
                <p>{pack.description}</p>
              </button>
            );
          })}
        </div>

        <div className="set-sec">
          <span className="lab">Voice &amp; Escalation</span>

          <div className="set-row">
            <label htmlFor="settingsSpeakerSelect">Speaker ID</label>
            <select
              id="settingsSpeakerSelect"
              className="set-sel"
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

          <div className="set-row">
            <div>
              <span>Native Script (Docs)</span>
              <span className="set-row-sub">
                Devanagari / Tamil script for Hinglish &amp; Tanglish
              </span>
            </div>
            <button
              type="button"
              className="ae-tg"
              role="switch"
              aria-checked={voiceSettings.nativeScript}
              aria-label="Use native Indic script"
              onClick={() =>
                updateVoiceSettings({ nativeScript: !voiceSettings.nativeScript })
              }
            />
          </div>

          <div className="set-row">
            <span>Default Roast</span>
            <div
              className="ae-matrix"
              style={{ width: 185, height: 36, marginTop: 0 }}
              role="group"
              aria-label="Default roast level"
            >
              {DEFAULT_ROAST_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className={`ae-cell${
                    voiceSettings.defaultRoastLevel === opt.id ? ' on' : ''
                  }`}
                  style={{ fontSize: 12 }}
                  onClick={() => updateVoiceSettings({ defaultRoastLevel: opt.id })}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="set-disclosure" role="note" aria-label="AI voice disclosure">
          <span className="lab">AI Voice Disclosure</span>
          <p>
            All spoken reminders, roasts, and gentle check-ins are AI-generated voices
            synthesized by Sarvam AI (<code>bulbul:v4-pro</code>), not real human callers.
          </p>
        </div>
      </div>
    </section>
  );
}
