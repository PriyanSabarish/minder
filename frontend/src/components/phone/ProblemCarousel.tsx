import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { partitionTodayTasks } from '../../core/ordering';
import { useRoastStore } from '../../core/store';
import { CarouselCard } from './CarouselCard';

const GAP_PX = 16;

function formatClock(): string {
  const now = new Date();
  return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
}

interface ProblemCarouselProps {
  deviceScale?: number;
}

export function ProblemCarousel({ deviceScale = 1 }: ProblemCarouselProps) {
  const tasks = useRoastStore((s) => s.tasks);
  const promotedTaskId = useRoastStore((s) => s.promotedTaskId);
  const carouselIndex = useRoastStore((s) => s.carouselIndex);
  const setCarouselIndex = useRoastStore((s) => s.setCarouselIndex);

  const carouselTasks = useMemo(
    () => partitionTodayTasks(tasks, new Date(), 4, promotedTaskId).carousel,
    [promotedTaskId, tasks],
  );

  const [exitingIds, setExitingIds] = useState<Set<string>>(() => new Set());
  const carRef = useRef<HTMLDivElement | null>(null);
  const rafRef = useRef<number>(0);
  const transitionRafRef = useRef<number>(0);
  const dragRef = useRef<{ startX: number; startLeft: number } | null>(null);

  const getStepWidth = useCallback((car: HTMLDivElement): number => {
    const first = car.firstElementChild as HTMLElement | null;
    if (!first || first.offsetWidth <= 0) {
      return 332 + GAP_PX;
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
    if (!promotedTaskId || !carRef.current) {
      return;
    }
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    carRef.current.scrollTo({ left: 0, behavior: reduced ? 'auto' : 'smooth' });
    syncCarouselVisuals();
  }, [promotedTaskId, syncCarouselVisuals]);

  useEffect(() => {
    const onResize = () => syncCarouselVisuals();
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      cancelAnimationFrame(rafRef.current);
      cancelAnimationFrame(transitionRafRef.current);
    };
  }, [syncCarouselVisuals]);

  const handleScroll = () => {
    cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(syncCarouselVisuals);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== 'mouse') {
      return;
    }
    const target = e.target as HTMLElement;
    if (target.closest('button, input, textarea, select')) {
      return;
    }
    const car = carRef.current;
    if (!car) {
      return;
    }
    dragRef.current = { startX: e.clientX, startLeft: car.scrollLeft };
    car.style.scrollSnapType = 'none';
    car.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const car = carRef.current;
    if (!drag || !car) {
      return;
    }
    const safeScale = deviceScale > 0 ? deviceScale : 1;
    car.scrollLeft = drag.startLeft - (e.clientX - drag.startX) / safeScale;
  };

  const finishPointerDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const car = carRef.current;
    if (!drag || !car) {
      return;
    }
    dragRef.current = null;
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

  const handleDotClick = (idx: number) => {
    const car = carRef.current;
    if (!car) {
      return;
    }
    const step = getStepWidth(car);
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    car.scrollTo({ left: idx * step, behavior: reduced ? 'auto' : 'smooth' });
  };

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
            <p>All clear &middot; {formatClock()}</p>
          </div>
          <h3>Nothing dodged today. Suspicious.</h3>
        </article>
      </div>
    );
  }

  return (
    <div className="carwrap">
      <div
        ref={carRef}
        className="car"
        role="region"
        aria-label="Dodged and overdue reminders"
        onScroll={handleScroll}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={finishPointerDrag}
        onPointerCancel={finishPointerDrag}
      >
        {carouselTasks.map((task) => (
          <CarouselCard
            key={task.id}
            task={task}
            isExiting={exitingIds.has(task.id)}
            onBeginExit={handleBeginExit}
            onHeightChange={animateHeightTransition}
          />
        ))}
      </div>

      {carouselTasks.length > 1 ? (
        <div className="dots" role="tablist" aria-label="Carousel pages">
          {carouselTasks.map((task, idx) => (
            <button
              key={task.id}
              type="button"
              role="tab"
              aria-selected={idx === carouselIndex}
              aria-label={`Card ${idx + 1} of ${carouselTasks.length}`}
              className={idx === carouselIndex ? 'on' : ''}
              onClick={() => handleDotClick(idx)}
            >
              <span />
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
