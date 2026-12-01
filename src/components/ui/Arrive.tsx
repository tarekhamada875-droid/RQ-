import React, { memo, useEffect, useRef, useState } from 'react';

/**
 * Arrive — IO-gated entrance wrapper (owner physics pass, 2026-12-01).
 *
 * Mistral-grade "content arrives instead of popping" for scrollable
 * lists, built for 2017–2020 Android: the wrapper holds its content at
 * opacity 0 (layout identical — no shift, no scroll jump) until it
 * enters the viewport, then plays the compositor-only `.arrive-in`
 * rise (translate3d + opacity, 140ms). The IntersectionObserver fires
 * ONCE per element and disconnects immediately — it costs nothing
 * during scrolling (no per-frame JS, no ScrollTrigger-style scrubbing).
 *
 * Used for the subscriber list — the one long scrollable list in the
 * garage UI. Short always-visible groups (stat tiles, grant rows) use
 * the pure-CSS `.arrive-group` instead; no JS at all there.
 *
 * The `delay` prop is the stagger (call sites cap it, e.g.
 * Math.min(index, 8) * 35). Fill-mode `backwards` keeps the from-state
 * during the delay and leaves no transform behind after the animation.
 *
 * jsdom (and exotic runtimes) have no IntersectionObserver — the component
 * arrives immediately, exactly like above-the-fold content does, so
 * component tests see fully visible content.
 */
interface ArriveProps {
  /** Stagger delay in ms (0 = no inline delay). */
  delay?: number;
  /** Extra classes on the wrapper (grid/flex layout classes belong here). */
  className?: string;
  children: React.ReactNode;
}

export const Arrive: React.FC<ArriveProps> = memo(({ delay = 0, className = '', children }) => {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          io.disconnect();
        }
      },
      // Fire slightly before the item is fully on-screen so the arrival
      // is seen from its first frame, not after it settles.
      { rootMargin: '0px 0px -8% 0px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  return (
    <div
      ref={ref}
      className={`${className} ${visible ? 'arrive-in' : 'arrive-pending'}`.trim()}
      style={delay > 0 ? { animationDelay: `${delay}ms` } : undefined}
    >
      {children}
    </div>
  );
});

Arrive.displayName = 'Arrive';
