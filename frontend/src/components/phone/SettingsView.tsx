import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  getCurrentSubscription,
  getNotificationPermission,
  getPushConfig,
  isIOSDevice,
  isPushSupported,
  isStandalonePWA,
  sendTestPush,
  setDemoChaseMode,
  subscribePush,
  unsubscribePush,
} from '../../adapters/pushClient';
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

  const [pushServerEnabled, setPushServerEnabled] = useState<boolean>(false);
  const [vapidPublicKey, setVapidPublicKey] = useState<string | null>(null);
  const [pushSubscribed, setPushSubscribed] = useState<boolean>(false);
  const [pushPermission, setPushPermission] = useState<NotificationPermission | 'unsupported'>(
    () => getNotificationPermission(),
  );
  const [demoChaseEnabled, setDemoChaseEnabled] = useState<boolean>(false);
  const [subscriptionCount, setSubscriptionCount] = useState<number>(0);
  const [pushBusy, setPushBusy] = useState<boolean>(false);
  const [testCountdown, setTestCountdown] = useState<number | null>(null);
  const countdownTimerRef = useRef<number | null>(null);

  const iosNotStandalone = useMemo(() => isIOSDevice() && !isStandalonePWA(), []);
  const pushSupported = useMemo(() => isPushSupported(), []);

  // Pre-fetch VAPID public key + subscription status on mount (and when Settings opens)
  // so clicking "Enable Mom Nudges" goes straight from Notification.requestPermission()
  // to pushManager.subscribe() without an intermediate network wait on iOS Safari.
  const refreshPushState = useCallback(async () => {
    setPushPermission(getNotificationPermission());
    try {
      const [cfg, sub] = await Promise.all([
        getPushConfig(),
        getCurrentSubscription(),
      ]);
      setPushServerEnabled(cfg.enabled);
      setVapidPublicKey(cfg.public_key);
      setDemoChaseEnabled(cfg.demo_chase_enabled);
      setSubscriptionCount(cfg.subscription_count);
      setPushSubscribed(Boolean(sub));
    } catch {
      // Backend unreachable or offline — leave controls safely degraded.
    }
  }, []);

  useEffect(() => {
    void refreshPushState();
  }, [refreshPushState]);

  useEffect(() => {
    if (active) {
      void refreshPushState();
    }
  }, [active, refreshPushState]);

  useEffect(() => {
    return () => {
      if (countdownTimerRef.current !== null) {
        window.clearInterval(countdownTimerRef.current);
      }
    };
  }, []);

  const handleTogglePushSubscription = async () => {
    if (pushBusy) {
      return;
    }
    setPushBusy(true);
    try {
      if (pushSubscribed) {
        await unsubscribePush();
        setPushSubscribed(false);
        setToast('Mom nudges disabled.');
      } else {
        const result = await subscribePush(undefined, vapidPublicKey);
        setPushPermission(result.permission);
        if (result.ok) {
          setPushSubscribed(true);
          setToast('Mom nudges enabled on this device.');
        } else {
          setToast(result.error || 'Could not enable push notifications.');
        }
      }
      await refreshPushState();
    } catch (err) {
      setToast(
        err instanceof Error ? err.message : 'Could not update push notifications.',
      );
    } finally {
      setPushBusy(false);
    }
  };

  const handleToggleDemoChase = async () => {
    const next = !demoChaseEnabled;
    setDemoChaseEnabled(next);
    try {
      const res = await setDemoChaseMode(undefined, next);
      setDemoChaseEnabled(res.demo_chase_enabled);
      setToast(
        res.demo_chase_enabled
          ? 'Demo Chase on — repeats every 30s (max 5).'
          : 'Demo Chase off — standard 15m interval.',
      );
    } catch (err) {
      setDemoChaseEnabled(!next);
      setToast(
        err instanceof Error ? err.message : 'Could not update Demo Chase mode.',
      );
    }
  };

  const handleLockScreenTest = async () => {
    if (pushBusy || testCountdown !== null) {
      return;
    }
    setPushBusy(true);
    try {
      const res = await sendTestPush(undefined, null, 5);
      const seconds = res.delay_seconds || 5;
      setTestCountdown(seconds);
      setToast(`Lock your iPhone now — nudge fires in ${seconds}s`);

      if (countdownTimerRef.current !== null) {
        window.clearInterval(countdownTimerRef.current);
      }
      let remaining = seconds;
      countdownTimerRef.current = window.setInterval(() => {
        remaining -= 1;
        if (remaining <= 0) {
          if (countdownTimerRef.current !== null) {
            window.clearInterval(countdownTimerRef.current);
            countdownTimerRef.current = null;
          }
          setTestCountdown(null);
        } else {
          setTestCountdown(remaining);
        }
      }, 1000);
    } catch (err) {
      setToast(
        err instanceof Error ? err.message : 'Could not trigger lock-screen test.',
      );
    } finally {
      setPushBusy(false);
    }
  };

  const pushStatus = useMemo<{ label: string; tone: 'active' | 'blocked' | 'off' }>(() => {
    if (pushPermission === 'denied') {
      return { label: 'Blocked', tone: 'blocked' };
    }
    if (pushSubscribed && pushPermission === 'granted') {
      return { label: 'Active', tone: 'active' };
    }
    return { label: 'Off', tone: 'off' };
  }, [pushPermission, pushSubscribed]);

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
            <div>
              <span>Hands-Free Auto-Listen</span>
              <span className="set-row-sub">
                Opens mic automatically after roast ends (1-turn silence auto-stop)
              </span>
            </div>
            <button
              type="button"
              className="ae-tg"
              role="switch"
              aria-checked={voiceSettings.handsFreeReply}
              aria-label="Toggle Hands-Free Auto-Listen"
              onClick={() =>
                updateVoiceSettings({
                  handsFreeReply: !voiceSettings.handsFreeReply,
                })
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

        <div className="set-sec" aria-label="iPhone Nudges (Web Push)">
          <div className="push-head">
            <span className="lab">iPhone Nudges (Web Push)</span>
            {!iosNotStandalone ? (
              <span className={`push-pill ${pushStatus.tone}`}>{pushStatus.label}</span>
            ) : null}
          </div>

          {iosNotStandalone ? (
            <div className="push-tip" role="note">
              <b>Install Minder on iPhone</b>
              <p>
                To get real iPhone Lock Screen nudges, tap <b>Share &rarr; Add to Home Screen</b> in
                Safari, then open Minder from your Home Screen.
              </p>
            </div>
          ) : (
            <div className="push-card">
              <div className="push-actions">
                <button
                  type="button"
                  className={`push-btn${pushSubscribed ? ' secondary' : ' primary'}`}
                  disabled={pushBusy || !pushSupported || (!pushServerEnabled && !pushSubscribed)}
                  onClick={() => void handleTogglePushSubscription()}
                >
                  {pushSubscribed ? 'Disable' : 'Enable Mom Nudges'}
                </button>
                <button
                  type="button"
                  className="push-btn secondary"
                  disabled={
                    pushBusy ||
                    testCountdown !== null ||
                    !pushServerEnabled ||
                    subscriptionCount === 0
                  }
                  onClick={() => void handleLockScreenTest()}
                >
                  {testCountdown !== null
                    ? `Firing in ${testCountdown}s…`
                    : 'Lock-Screen Test (5s)'}
                </button>
              </div>

              {!pushServerEnabled ? (
                <p className="push-note">
                  Add VAPID keys to <code>backend/.env</code> (via{' '}
                  <code>scripts/generate_vapid.py</code>) to activate live pushes.
                </p>
              ) : null}

              <div className="set-row push-chase-row">
                <div>
                  <span>Demo Chase (30s repeat)</span>
                  <span className="set-row-sub">
                    Persistent lock-screen follow-ups every 30s (capped at 5)
                  </span>
                </div>
                <button
                  type="button"
                  className="ae-tg"
                  role="switch"
                  aria-checked={demoChaseEnabled}
                  aria-label="Toggle Demo Chase 30s repeat"
                  onClick={() => void handleToggleDemoChase()}
                />
              </div>
            </div>
          )}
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
