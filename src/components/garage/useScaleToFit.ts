/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useLayoutEffect, useRef, useState } from 'react';

export const fitScale = (available: number, content: number): number => {
  if (available <= 0 || content <= 0) return 1;
  return Math.min(1, available / content);
};

export const useScaleToFit = () => {
  const outerRef = useRef<HTMLDivElement>(null);
  const [inner, setInner] = useState<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const outer = outerRef.current;
    if (!outer || !inner) return;
    const fit = () => {
      const scale = fitScale(outer.clientHeight, inner.offsetHeight);
      inner.style.transform = scale < 1 ? `scale(${scale})` : '';
    };
    fit();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', fit);
      return () => window.removeEventListener('resize', fit);
    }
    const observer = new ResizeObserver(fit);
    observer.observe(outer);
    observer.observe(inner);
    return () => observer.disconnect();
  }, [inner]);

  return { outerRef, innerRef: setInner };
};
