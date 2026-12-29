import {
  launchLivingCard,
  unlockAudioForGesture,
} from '../../adapters/ttsController';
import { useLiveClock } from '../../adapters/useLiveClock';
import { useRoastStore } from '../../core/store';
import { formatDueLabel } from '../../core/timeMapping';

export function MomBanner() {
  const momBanner = useRoastStore((s) => s.momBanner);
  const tasks = useRoastStore((s) => s.tasks);
  const dismissMomBanner = useRoastStore((s) => s.dismissMomBanner);
  const { nowMs, tzOffsetMinutes } = useLiveClock();

  const linkedTask = momBanner
    ? tasks.find((t) => t.id === momBanner.taskId) ?? null
    : null;
  const bannerTone =
    momBanner?.tone ??
    (linkedTask
      ? linkedTask.gentle_mode
        ? 'gentle'
        : linkedTask.snooze_count === 0
          ? 'reminder'
          : 'roast'
      : 'roast');
  const dueHint = linkedTask?.due_at
    ? formatDueLabel(linkedTask.due_at, nowMs, tzOffsetMinutes, { compact: true }).label
    : 'now';

  const handleOpen = () => {
    if (!momBanner) {
      return;
    }
    unlockAudioForGesture();
    const targetId = momBanner.taskId;
    dismissMomBanner();
    void launchLivingCard(targetId, { spotlight: false });
  };

  return (
    <div
      className={`mom-banner tone-${bannerTone}${momBanner ? ' show' : ''}`}
      role="alert"
      aria-live="assertive"
      aria-hidden={!momBanner}
      onClick={handleOpen}
      data-testid="mom-banner"
    >
      <div className="mb-top">
        <span className="mb-brand">
          <span className="mb-pulse" aria-hidden="true" />
          <span>{momBanner?.eyebrow ?? 'Minder · Nudge'}</span>
        </span>
        <button
          type="button"
          className="mb-close"
          aria-label="Dismiss notification"
          onClick={(e) => {
            e.stopPropagation();
            dismissMomBanner();
          }}
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
      </div>
      <p className="mb-title">{momBanner?.title ?? ''}</p>
      <p className="mb-teaser">{momBanner?.teaser ?? ''}</p>
      <div className="mb-foot">
        <span className="mb-cta">Tap to answer &rarr;</span>
        <span className="mb-hint">{dueHint}</span>
      </div>
    </div>
  );
}
