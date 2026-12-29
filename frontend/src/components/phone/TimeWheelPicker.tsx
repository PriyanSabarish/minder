import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';

import type { Meridiem } from '../../core/timeMapping';

export interface TimeWheelPickerProps {
  hour12: number; // 1..12
  minute: number; // 0..59
  period: Meridiem; // 'AM' | 'PM'
  disabled?: boolean;
  onChange: (
    patch: Partial<{ hour12: number; minute: number; period: Meridiem }>,
  ) => void;
}

const ITEM_HEIGHT = 40;
const HOURS: readonly number[] = Array.from({ length: 12 }, (_, i) => i + 1);
const MINUTES: readonly number[] = Array.from({ length: 60 }, (_, i) => i);
const PERIODS: readonly Meridiem[] = ['AM', 'PM'];

interface WheelColumnProps<T extends string | number> {
  label: string;
  items: readonly T[];
  value: T;
  formatItem: (item: T) => string;
  disabled?: boolean;
  columnClassName?: string;
  toggleOnActiveClick?: boolean;
  testId: string;
  onSelect: (value: T) => void;
}

function WheelColumn<T extends string | number>({
  label,
  items,
  value,
  formatItem,
  disabled = false,
  columnClassName = '',
  toggleOnActiveClick = false,
  testId,
  onSelect,
}: WheelColumnProps<T>) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const debounceRef = useRef<number | null>(null);
  const programmaticTargetRef = useRef<number | null>(null);
  const programmaticClearTimerRef = useRef<number | null>(null);
  const lastReportedIdxRef = useRef<number>(Math.max(0, items.indexOf(value)));

  const activeIndex = Math.max(0, items.indexOf(value));

  const clearProgrammaticGuard = useCallback(() => {
    programmaticTargetRef.current = null;
    if (programmaticClearTimerRef.current !== null) {
      window.clearTimeout(programmaticClearTimerRef.current);
      programmaticClearTimerRef.current = null;
    }
  }, []);

  const scrollToIndex = useCallback(
    (idx: number, smooth: boolean) => {
      const el = scrollRef.current;
      if (!el) {
        return;
      }
      const clamped = Math.max(0, Math.min(items.length - 1, idx));
      const targetTop = clamped * ITEM_HEIGHT;
      if (Math.abs(el.scrollTop - targetTop) < 1) {
        clearProgrammaticGuard();
        return;
      }
      clearProgrammaticGuard();
      programmaticTargetRef.current = targetTop;
      const guardMs = smooth
        ? Math.min(900, Math.round(280 + Math.abs(targetTop - el.scrollTop) * 0.45))
        : 100;
      programmaticClearTimerRef.current = window.setTimeout(() => {
        programmaticTargetRef.current = null;
        programmaticClearTimerRef.current = null;
      }, guardMs);
      if (smooth) {
        el.scrollTo({ top: targetTop, behavior: 'smooth' });
      } else {
        el.scrollTop = targetTop;
      }
    },
    [clearProgrammaticGuard, items.length],
  );

  // Instant non-animated sync on mount and external updates (e.g. sheet open, No-time off, Saaras parse)
  useLayoutEffect(() => {
    lastReportedIdxRef.current = activeIndex;
    scrollToIndex(activeIndex, false);
  }, [activeIndex, scrollToIndex]);

  useEffect(() => {
    return () => {
      if (debounceRef.current !== null) {
        window.clearTimeout(debounceRef.current);
      }
      if (programmaticClearTimerRef.current !== null) {
        window.clearTimeout(programmaticClearTimerRef.current);
      }
    };
  }, []);

  const syncFromScrollPosition = useCallback(
    (snapAfter: boolean) => {
      const el = scrollRef.current;
      if (!el || disabled) {
        return;
      }
      const idx = Math.max(
        0,
        Math.min(items.length - 1, Math.round(el.scrollTop / ITEM_HEIGHT)),
      );
      if (idx !== lastReportedIdxRef.current) {
        lastReportedIdxRef.current = idx;
        onSelect(items[idx]);
      }
      if (snapAfter) {
        const snappedTop = idx * ITEM_HEIGHT;
        if (Math.abs(el.scrollTop - snappedTop) > 1) {
          scrollToIndex(idx, true);
        }
      }
    },
    [disabled, items, onSelect, scrollToIndex],
  );

  // Live + debounced onScroll sync (works on iOS Safari without relying on scrollend)
  const handleScroll = () => {
    const el = scrollRef.current;
    if (disabled || !el) {
      return;
    }
    if (programmaticTargetRef.current !== null) {
      if (Math.abs(el.scrollTop - programmaticTargetRef.current) <= 2) {
        clearProgrammaticGuard();
      }
      return;
    }
    syncFromScrollPosition(false);
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current);
    }
    debounceRef.current = window.setTimeout(() => {
      debounceRef.current = null;
      syncFromScrollPosition(true);
    }, 110);
  };

  const handleItemClick = (idx: number) => {
    if (disabled) {
      return;
    }
    // Allow tapping the active AM/PM item to toggle directly between AM and PM
    const targetIdx =
      toggleOnActiveClick && idx === activeIndex && items.length === 2
        ? (idx + 1) % 2
        : idx;
    lastReportedIdxRef.current = targetIdx;
    onSelect(items[targetIdx]);
    scrollToIndex(targetIdx, true);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (disabled) {
      return;
    }
    let nextIdx: number | null = null;
    if (e.key === 'ArrowDown') {
      nextIdx = Math.min(items.length - 1, activeIndex + 1);
    } else if (e.key === 'ArrowUp') {
      nextIdx = Math.max(0, activeIndex - 1);
    } else if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = items.length - 1;
    }
    if (nextIdx !== null) {
      e.preventDefault();
      lastReportedIdxRef.current = nextIdx;
      onSelect(items[nextIdx]);
      scrollToIndex(nextIdx, true);
    }
  };

  return (
    <div
      ref={scrollRef}
      className={`tw-col${columnClassName ? ` ${columnClassName}` : ''}`}
      role="listbox"
      tabIndex={disabled ? -1 : 0}
      aria-label={label}
      aria-disabled={disabled}
      data-testid={testId}
      onScroll={handleScroll}
      onKeyDown={handleKeyDown}
    >
      <div className="tw-spacer" aria-hidden="true" />
      {items.map((item, idx) => {
        const isSelected = idx === activeIndex;
        return (
          <button
            key={String(item)}
            type="button"
            role="option"
            aria-selected={isSelected}
            tabIndex={-1}
            disabled={disabled}
            className={`tw-item${isSelected ? ' on' : ''}`}
            onClick={() => handleItemClick(idx)}
          >
            {formatItem(item)}
          </button>
        );
      })}
      <div className="tw-spacer" aria-hidden="true" />
    </div>
  );
}

export function TimeWheelPicker({
  hour12,
  minute,
  period,
  disabled = false,
  onChange,
}: TimeWheelPickerProps) {
  const formattedSummary = `${hour12}:${String(minute).padStart(2, '0')} ${period}`;

  return (
    <div
      className={`tw-inline${disabled ? ' off' : ''}`}
      role="group"
      aria-label={`Reminder time ${formattedSummary}`}
      aria-live="polite"
      aria-disabled={disabled}
      data-testid="time-wheel-picker"
      data-time-value={formattedSummary}
    >
      <div className="tw-mask top" aria-hidden="true" />
      <div className="tw-mask bottom" aria-hidden="true" />

      <WheelColumn
        label="Hours"
        items={HOURS}
        value={hour12}
        formatItem={(h) => String(h)}
        disabled={disabled}
        columnClassName="hours"
        testId="tw-hours"
        onSelect={(nextHour) => onChange({ hour12: nextHour })}
      />

      <span className="tw-colon" aria-hidden="true">
        :
      </span>

      <WheelColumn
        label="Minutes"
        items={MINUTES}
        value={minute}
        formatItem={(m) => String(m).padStart(2, '0')}
        disabled={disabled}
        columnClassName="minutes"
        testId="tw-minutes"
        onSelect={(nextMinute) => onChange({ minute: nextMinute })}
      />

      <WheelColumn
        label="AM or PM"
        items={PERIODS}
        value={period}
        formatItem={(p) => p}
        disabled={disabled}
        columnClassName="period"
        toggleOnActiveClick
        testId="tw-period"
        onSelect={(nextPeriod) => onChange({ period: nextPeriod })}
      />
    </div>
  );
}
