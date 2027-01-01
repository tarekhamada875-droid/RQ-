import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildRenewalPriceTagKeyframes,
  launchRenewalPriceTagFlight,
  RENEWAL_PRICE_TAG_FALLBACK_MS,
  sweepRenewalPriceTagFlight,
  type RenewalPriceFlightRect,
} from './renewalPriceFlight';

const rect = (top: number, left: number): RenewalPriceFlightRect => ({ top, left, width: 40, height: 24 });
const animationProto = HTMLElement.prototype as unknown as { animate?: unknown };
let originalAnimate: unknown;

const stubAnimate = () => {
  const animateStub = vi.fn(() => ({ cancel: vi.fn(), onfinish: null as null | (() => void), oncancel: null }));
  animationProto.animate = animateStub;
  return animateStub;
};

beforeEach(() => {
  originalAnimate = animationProto.animate;
  vi.useFakeTimers();
});

afterEach(() => {
  sweepRenewalPriceTagFlight();
  vi.useRealTimers();
  if (typeof originalAnimate === 'function') animationProto.animate = originalAnimate;
  else delete animationProto.animate;
});

describe('renewalPriceFlight', () => {
  it('builds one transform and opacity price-tag path', () => {
    const frames = buildRenewalPriceTagKeyframes(120, 240);

    expect(frames).toHaveLength(21);
    expect(frames[0].transform).toContain('translate');
    expect(frames[frames.length - 1].opacity).toBe(0);
    for (const frame of frames) {
      expect(frame.transform).toBeDefined();
      expect(frame.opacity).toBeDefined();
      for (const key of Object.keys(frame)) {
        expect(['transform', 'opacity', 'offset', 'easing']).toContain(key);
      }
    }
  });

  it('flies one price tag and lands the selected price once', () => {
    const animateStub = stubAnimate();
    const onLand = vi.fn();

    launchRenewalPriceTagFlight({
      source: rect(0, 0),
      target: rect(300, 200),
      label: '٤٥٠',
      onLand,
    });

    expect(animateStub).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('[data-rq-flight="renewal-price-tag"]')).toHaveLength(1);
    expect(document.querySelector('[data-rq-flight="renewal-price-tag"]')).toHaveTextContent('٤٥٠');

    const animation = animateStub.mock.results[0].value;
    animation.onfinish?.();
    expect(onLand).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('[data-rq-flight="renewal-price-tag"]')).toHaveLength(0);
  });

  it('uses the fallback landing and never lands twice', () => {
    stubAnimate();
    const onLand = vi.fn();

    launchRenewalPriceTagFlight({
      source: rect(0, 0),
      target: rect(300, 200),
      label: '٢٠٠',
      onLand,
    });

    vi.advanceTimersByTime(RENEWAL_PRICE_TAG_FALLBACK_MS);
    vi.advanceTimersByTime(RENEWAL_PRICE_TAG_FALLBACK_MS);
    expect(onLand).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('[data-rq-flight="renewal-price-tag"]')).toHaveLength(0);
  });

  it('sweeps an active tag without landing it', () => {
    const animateStub = stubAnimate();
    const onLand = vi.fn();
    const handle = launchRenewalPriceTagFlight({
      source: rect(0, 0),
      target: rect(300, 200),
      label: '٨٠٠',
      onLand,
    });

    handle?.cancel();
    vi.advanceTimersByTime(5_000);
    expect(animateStub.mock.results[0].value.cancel).toHaveBeenCalledTimes(1);
    expect(onLand).not.toHaveBeenCalled();
    expect(document.querySelectorAll('[data-rq-flight="renewal-price-tag"]')).toHaveLength(0);
  });

  it('lands immediately when Web Animations are unavailable', () => {
    delete animationProto.animate;
    const onLand = vi.fn();

    const handle = launchRenewalPriceTagFlight({
      source: rect(0, 0),
      target: rect(300, 200),
      label: '١١٠٠',
      onLand,
    });

    expect(handle).toBeNull();
    expect(onLand).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('[data-rq-flight="renewal-price-tag"]')).toHaveLength(0);
  });
});
