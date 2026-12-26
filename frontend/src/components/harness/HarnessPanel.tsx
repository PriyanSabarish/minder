import { useRoastStore } from '../../core/store';
import { DemoTriggers } from './DemoTriggers';
import { FeedbackLog } from './FeedbackLog';
import { PrismMonitor } from './PrismMonitor';
import { StressPresets } from './StressPresets';
import { TagSandbox } from './TagSandbox';
import { VoiceSettingsDeck } from './VoiceSettingsDeck';

export function HarnessPanel() {
  const health = useRoastStore((s) => s.health);
  const voiceSettings = useRoastStore((s) => s.voiceSettings);

  const isLive = Boolean(health?.sarvam_key_configured);
  const streamingActive =
    voiceSettings.streamingPreferred && Boolean(health?.streaming_enabled);

  return (
    <aside
      className="panel"
      aria-label="Bulbul v4 Pro and Sarvam Prism Test Harness"
      data-testid="desktop-harness-panel"
    >
      <div className="phead">
        <span className={`badge${isLive ? ' live' : health ? ' warn' : ''}`}>
          <i aria-hidden="true" />
          {isLive
            ? `bulbul:v4-pro · Live FastAPI · ${streamingActive ? 'Stream' : 'REST'}`
            : health
              ? 'bulbul:v4-pro · Key Missing'
              : 'FastAPI Offline'}
        </span>
        <h1>Roast Reminder Harness</h1>
        <p>
          Wired to official <code>bulbul:v4-pro</code> voice IDs, 12 emotion/sound
          tags, multi-take auditioning, Mayura 3-script A/B/C, Prism&rsquo;s
          distress-first gate, and SQLite feedback export.
        </p>
      </div>

      {/* 1. Voice & Settings Deck */}
      <VoiceSettingsDeck />

      {/* 2. 12-Tag Sandbox & Multi-Take Auditioner */}
      <TagSandbox />

      {/* 3. One-Click Stress Presets (Pivot, Mayura 3-Script A/B/C, Whisper Matrix) */}
      <StressPresets />

      {/* 4. Sarvam Prism 3-Question Probability Monitor & Safety Gate */}
      <PrismMonitor />

      {/* 5. Fast Demo Triggers & 6 Greeting Scenarios */}
      <DemoTriggers />

      {/* 6. Active Clip Telemetry, SQLite Feedback Log & Markdown Exporter */}
      <FeedbackLog />
    </aside>
  );
}
