/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildPackagePriceFlightKeyframes,
  PackagePriceFlightController,
  type PackagePriceFlightRequest,
} from './packagePriceFlight';

const origin = { top: 100, left: 20, width: 80, height: 30 };
const targetRect = { top: 500, left: 220, width: 100, height: 20, right: 320, bottom: 520, x: 220, y: 500, toJSON: () => ({}) } as DOMRect;
const request: PackagePriceFlightRequest = {
  optionId: 'p1',
  origin,
  text: '٢٠',
};
const originalAnimate = HTMLElement.prototype.animate;
let controller: PackagePriceFlightController | null = null;
const targets: HTMLElement[] = [];

afterEach(() => {
  controller?.destroy();
  controller = null;
  targets.forEach((target) => target.remove());
  targets.length = 0;
  if (originalAnimate) HTMLElement.prototype.animate = originalAnimate;
  else delete (HTMLElement.prototype as any).animate;
});

const mockAnimation = () => {
  const animations: Array<{
    onfinish: null | (() => void);
    oncancel: null | (() => void);
    cancel: ReturnType<typeof vi.fn>;
  }> = [];
  const animate = vi.fn(function () {
    const animation = {
      onfinish: null as null | (() => void),
      oncancel: null as null | (() => void),
      cancel: vi.fn(function (this: { oncancel: null | (() => void) }) {
        this.oncancel?.();
      }),
    };
    animations.push(animation);
    return animation;
  });
  HTMLElement.prototype.animate = animate as unknown as typeof HTMLElement.prototype.animate;
  return { animations, animate };
};

const makeTarget = () => {
  const target = document.createElement('strong');
  vi.spyOn(target, 'getBoundingClientRect').mockReturnValue(targetRect);
  document.body.appendChild(target);
  targets.push(target);
  return target;
};

describe('package price flight', () => {
  it('builds a bounded spring path using only transform and opacity', () => {
    const keyframes = buildPackagePriceFlightKeyframes(origin, targetRect, 80, 40);

    expect(keyframes).toHaveLength(6);
    expect(keyframes[0].offset).toBe(0);
    expect(keyframes.at(-1)?.offset).toBe(1);
    expect(keyframes[0].transform).toContain('translate3d(20px, 95px, 0)');
    expect(keyframes.at(-1)?.transform).toContain('translate3d(230px, 490px, 0)');
    for (const keyframe of keyframes) {
      const transform = String(keyframe.transform);
      expect(transform).toContain('scale(');
      expect(keyframe.opacity).toBeDefined();
      expect(transform).not.toMatch(/\b(top|left|width|height)\b/);
      const scale = Number(transform.match(/scale\(([\d.]+)\)/)?.[1]);
      expect(scale).toBeLessThanOrEqual(1.55);
    }
  });

  it('lands once and resolves the handle', async () => {
    const { animations } = mockAnimation();
    controller = new PackagePriceFlightController();
    const onLand = vi.fn();
    const handle = controller.launch(request, makeTarget(), onLand);

    expect(handle).not.toBeNull();
    animations[0].onfinish?.();
    await handle?.landed;

    expect(onLand).toHaveBeenCalledOnce();
    expect(onLand).toHaveBeenCalledWith('٢٠');
    expect(animations[0].cancel).toHaveBeenCalledOnce();
    const flyer = document.querySelector<HTMLElement>('[data-rq-package-price-flight="true"]');
    expect(flyer).toHaveStyle({ opacity: '0' });
  });

  it('cancels the active animation and reuses one flyer node', async () => {
    const { animations } = mockAnimation();
    controller = new PackagePriceFlightController();
    const target = makeTarget();
    const first = controller.launch(request, target);
    const second = controller.launch({ ...request, optionId: 'p2', text: '١٠٠' }, target);

    expect(document.querySelectorAll('[data-rq-package-price-flight="true"]')).toHaveLength(1);
    expect(animations[0].cancel).toHaveBeenCalledOnce();
    await first?.landed;

    second?.sweep();
    await second?.landed;
    expect(animations[1].cancel).toHaveBeenCalledOnce();
    controller.destroy();
    expect(document.querySelector('[data-rq-package-price-flight="true"]')).toBeNull();
  });
});
