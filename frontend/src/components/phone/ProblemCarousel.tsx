import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useLiveClock } from '../../adapters/useLiveClock';
import { partitionTodayTasks } from '../../core/ordering';
import { useRoastStore } from '../../core/store';
import { formatClock24 } from '../../core/timeMapping';
import { CarouselCard } from './CarouselCard';

const GAP_PX = 16;

interface ProblemCarouselProps {
  deviceScale?: number;
}

export function ProblemCarousel({ deviceScale = 1 }: ProblemCarouselProps) {
  const tasks = useRoastStore((s) => s.tasks);
  const promotedTaskId = useRoastStore((s) => s.promotedTaskId);
  const livingCard = useRoastStore((s) => s.livingCard);
  const carouselIndex = useRoastStore((s) => s.carouselIndex);
  const setCarouselIndex = useRoastStore((s) => s.setCarouselIndex);
  const { nowMs, tzOffsetMinutes } = useLiveClock();

  const pinnedId =
    livingCard.state !== 'IDLE' && livingCard.activeTaskId
      ? livingCard.activeTaskId
      : promotedTaskId;

  const carouselTasks = useMemo(
    () => partitionTodayTasks(tasks, nowMs, 4, pinnedId).carousel,
    [nowMs, pinnedId, tasks],
  );
  const isVoiceActive = livingCard.state !== 'IDLE';
  const isSpotlight = livingCard.spotlight && isVoiceActive;
  const liveClockLabel = useMemo(
    () => formatClock24(nowMs, tzOffsetMinutes),
    [nowMs, tzOffsetMinutes],
  );

  const [exitingIds, setExitingIds] = useState<Set<string>>(() => new Set());
  const carRef = useRef<HTMLDivElement | null>(null);
  const rafRef = useRef<number>(0);
  const transitionRafRef = useRef<number>(0);
  const dragRef = useRef<{
    startX: number;
    startLeft: number;
    moved: boolean;
    captured: boolean;
  } | null>(null);
  const touchStartXRef = useRef<number | null>(null);
  const didSwipeRef = useRef<boolean>(false);
  const clearSwipeTimerRef = useRef<number>(0);

  const markSwiped = useCallback(() => {
    didSwipeRef.current = true;
    window.clearTimeout(clearSwipeTimerRef.current);
    clearSwipeTimerRef.current = window.setTimeout(() => {
      didSwipeRef.current = false;
    }, 220);
  }, []);

  const shouldIgnoreTap = useCallback(() => didSwipeRef.current, []);

  const getStepWidth = useCallback((car: HTMLDivElement): number => {
    const first = car.firstElementChild as HTMLElement | null;
    if (!first || first.offsetWidth <= 0) {
      return 350 + GAP_PX;
    }
    return first.offsetWidth + GAP_PX;
  }, []);

  const syncCarouselVisuals = useCallback(() => {
    const car = carRef.current;
    if (!car) {
      return;
    }
    const cards = Array.from(car.children) as HTMLElement[];
    if (cards.length === 0) {
      return;
    }
    const step = getStepWidth(car);

    cards.forEach((el, idx) => {
      const dist = (idx * step - car.scrollLeft) / step;
      const d = Math.min(1, Math.abs(dist));
      el.style.setProperty('--d', d.toFixed(3));
    });

    const pos = Math.max(0, Math.min(cards.length - 1, car.scrollLeft / step));
    const lo = Math.floor(pos);
    const hi = Math.min(cards.length - 1, lo + 1);
    const loHeight = cards[lo].offsetHeight;
    const hiHeight = cards[hi].offsetHeight;
    const interpolatedHeight = loHeight + (hiHeight - loHeight) * (pos - lo);
    car.style.height = `${interpolatedHeight}px`;

    const roundedIdx = Math.max(0, Math.min(cards.length - 1, Math.round(car.scrollLeft / step)));
    if (roundedIdx !== useRoastStore.getState().carouselIndex) {
      setCarouselIndex(roundedIdx);
    }
  }, [getStepWidth, setCarouselIndex]);

  const animateHeightTransition = useCallback(() => {
    cancelAnimationFrame(transitionRafRef.current);
    const start = performance.now();
    const tick = () => {
      syncCarouselVisuals();
      if (performance.now() - start < 400) {
        transitionRafRef.current = requestAnimationFrame(tick);
      }
    };
    transitionRafRef.current = requestAnimationFrame(tick);
  }, [syncCarouselVisuals]);

  useEffect(() => {
    if (carouselTasks.length === 0) {
      return;
    }
    const clampedIndex = Math.min(carouselIndex, carouselTasks.length - 1);
    if (clampedIndex !== carouselIndex) {
      setCarouselIndex(clampedIndex);
    }
    const car = carRef.current;
    if (car) {
      const step = getStepWidth(car);
      car.scrollLeft = clampedIndex * step;
      syncCarouselVisuals();
    }
  }, [carouselTasks.length, getStepWidth, setCarouselIndex, syncCarouselVisuals]);

  useEffect(() => {
    const targetId =
      livingCard.state !== 'IDLE' && livingCard.activeTaskId
        ? livingCard.activeTaskId
        : promotedTaskId;
    if (!targetId || !carRef.current) {
      return;
    }
    const idx = carouselTasks.findIndex((t) => t.id === targetId);
    const step = getStepWidth(carRef.current);
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    carRef.current.scrollTo({
      left: Math.max(0, idx) * step,
      behavior: reduced ? 'auto' : 'smooth',
    });
    syncCarouselVisuals();
  }, [
    carouselTasks,
    getStepWidth,
    livingCard.activeTaskId,
    livingCard.state,
    promotedTaskId,
    syncCarouselVisuals,
  ]);

  useEffect(() => {
    const onResize = () => syncCarouselVisuals();
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      cancelAnimationFrame(rafRef.current);
      cancelAnimationFrame(transitionRafRef.current);
      window.clearTimeout(clearSwipeTimerRef.current);
    };
  }, [syncCarouselVisuals]);

  const handleScroll = () => {
    cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(syncCarouselVisuals);
  };

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length > 0) {
      touchStartXRef.current = e.touches[0].clientX;
    }
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (touchStartXRef.current === null || e.touches.length === 0) {
      return;
    }
    if (Math.abs(e.touches[0].clientX - touchStartXRef.current) > 8) {
      markSwiped();
    }
  };

  const handleTouchEnd = () => {
    touchStartXRef.current = null;
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (isSpotlight || isVoiceActive || e.pointerType !== 'mouse') {
      return;
    }
    const target = e.target as HTMLElement;
    if (target.closest('button:not(.lc-roast-btn), input, textarea, select')) {
      return;
    }
    const car = carRef.current;
    if (!car) {
      return;
    }
    // Defer setPointerCapture until actual horizontal drag (>8px) so normal clicks on
    // .lc-roast-btn deliver their native click event without being captured by .car.
    dragRef.current = {
      startX: e.clientX,
      startLeft: car.scrollLeft,
      moved: false,
      captured: false,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const car = carRef.current;
    if (!drag || !car) {
      return;
    }
    const safeScale = deviceScale > 0 ? deviceScale : 1;
    const dx = (e.clientX - drag.startX) / safeScale;
    if (!drag.moved && Math.abs(dx) > 8) {
      drag.moved = true;
      markSwiped();
      if (!drag.captured) {
        drag.captured = true;
        car.style.scrollSnapType = 'none';
        try {
          car.setPointerCapture(e.pointerId);
        } catch {
          // Ignore if pointer already released
        }
      }
    }
    if (drag.moved) {
      car.scrollLeft = drag.startLeft - dx;
    }
  };

  const finishPointerDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const car = carRef.current;
    if (!drag || !car) {
      return;
    }
    dragRef.current = null;
    if (!drag.moved) {
      return;
    }
    markSwiped();
    if (drag.captured) {
      try {
        car.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore if capture was already released
      }
    }
    const safeScale = deviceScale > 0 ? deviceScale : 1;
    const dx = (e.clientX - drag.startX) / safeScale;
    const step = getStepWidth(car);
    let idx = Math.round(car.scrollLeft / step);
    if (Math.abs(dx) > 40) {
      const bias = dx < 0 ? step * 0.45 : -step * 0.45;
      idx = Math.max(
        0,
        Math.min(car.children.length - 1, Math.round((car.scrollLeft + bias) / step)),
      );
    }
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    car.scrollTo({ left: idx * step, behavior: reduced ? 'auto' : 'smooth' });
    window.setTimeout(() => {
      if (carRef.current) {
        carRef.current.style.scrollSnapType = '';
      }
    }, 360);
  };

  const handleAdvanceNext = useCallback(() => {
    const car = carRef.current;
    if (!car || carouselTasks.length <= 1 || isVoiceActive) {
      return;
    }
    const nextIdx = (carouselIndex + 1) % carouselTasks.length;
    const step = getStepWidth(car);
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    car.scrollTo({ left: nextIdx * step, behavior: reduced ? 'auto' : 'smooth' });
  }, [carouselIndex, carouselTasks.length, getStepWidth, isVoiceActive]);

  const handleBeginExit = useCallback(
    (taskId: string, onAfterAnimation: () => Promise<void>) => {
      setExitingIds((prev) => {
        const next = new Set(prev);
        next.add(taskId);
        return next;
      });
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      window.setTimeout(() => {
        void onAfterAnimation().finally(() => {
          setExitingIds((prev) => {
            const next = new Set(prev);
            next.delete(taskId);
            return next;
          });
        });
      }, reduced ? 0 : 280);
    },
    [],
  );

  if (carouselTasks.length === 0) {
    return (
      <div className="carwrap">
        <article className="clear">
          <div className="clabel">
            <i aria-hidden="true" />
            <p>All clear &middot; {liveClockLabel}</p>
          </div>
          <h3>Nothing dodged today. Suspicious.</h3>
        </article>
      </div>
    );
  }

  const showStackPeek = carouselTasks.length > 1 && !isSpotlight && !isVoiceActive;

  return (
    <div className={`carwrap${showStackPeek ? ' has-peek' : ''}`}>
      {showStackPeek ? <div className="deck-peek" aria-hidden="true" /> : null}
      <div
        ref={carRef}
        className={`car${isVoiceActive ? ' voice-locked' : ''}`}
        role="region"
        aria-label="Dodged and overdue reminders"
        onScroll={handleScroll}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchEnd}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={finishPointerDrag}
        onPointerCancel={finishPointerDrag}
      >
        {carouselTasks.map((task, idx) => (
          <CarouselCard
            key={task.id}
            task={task}
            cardIndex={idx}
            totalCards={carouselTasks.length}
            isExiting={exitingIds.has(task.id)}
            onBeginExit={handleBeginExit}
            onHeightChange={animateHeightTransition}
            onAdvanceNext={handleAdvanceNext}
            shouldIgnoreTap={shouldIgnoreTap}
          />
        ))}
      </div>
    </div>
  );
}
