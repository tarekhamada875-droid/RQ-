/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export interface PackagePriceRect {
  readonly top: number;
  readonly left: number;
  readonly width: number;
  readonly height: number;
}

export interface PackagePriceFlightRequest {
  readonly optionId: string;
  readonly origin: PackagePriceRect;
  readonly text: string;
}

export interface PackagePriceFlightHandle {
  readonly landed: Promise<void>;
  readonly sweep: () => void;
}

export const PACKAGE_PRICE_FLIGHT_MS = 920;

const OFFSCREEN_TRANSFORM = 'translate3d(-9999px, -9999px, 0)';

const supportsPackagePriceFlight = (): boolean =>
  typeof document !== 'undefined'
  && typeof HTMLElement !== 'undefined'
  && typeof HTMLElement.prototype.animate === 'function';

interface FlightPoint {
  readonly t: number;
  readonly x: number;
  readonly y: number;
  readonly s: number;
  readonly o: number;
}

export const buildPackagePriceFlightKeyframes = (
  origin: PackagePriceRect,
  target: PackagePriceRect,
  flyerWidth: number,
  flyerHeight: number,
): Keyframe[] => {
  const startX = origin.left + origin.width / 2;
  const startY = origin.top + origin.height / 2;
  const endX = target.left + target.width / 2;
  const endY = target.top + target.height / 2;
  const apexX = (startX + endX) / 2;
  const apexY = startY - 34;
  const driftX = apexX + (endX - apexX) * 0.14;
  const driftY = apexY + 6;
  const points: FlightPoint[] = [
    { t: 0, x: startX, y: startY, s: 0.85, o: 1 },
    { t: 0.28, x: apexX, y: apexY, s: 1.52, o: 1 },
    { t: 0.56, x: driftX, y: driftY, s: 1.55, o: 1 },
    { t: 0.8, x: endX, y: endY + 8, s: 0.68, o: 1 },
    { t: 0.91, x: endX, y: endY - 8, s: 0.62, o: 1 },
    { t: 1, x: endX, y: endY, s: 0.55, o: 0.92 },
  ];
  const halfWidth = flyerWidth / 2;
  const halfHeight = flyerHeight / 2;
  return points.map((point) => ({
    transform: `translate3d(${point.x - halfWidth}px, ${point.y - halfHeight}px, 0) scale(${point.s})`,
    opacity: point.o,
    offset: point.t,
  }));
};

export class PackagePriceFlightController {
  private flyer: HTMLSpanElement | null = null;
  private activeSweep: (() => void) | null = null;
  private flightId = 0;

  private getFlyer(): HTMLSpanElement {
    if (!this.flyer) {
      const flyer = document.createElement('span');
      flyer.className = 'flying-price';
      flyer.dataset.rqPackagePriceFlight = 'true';
      flyer.setAttribute('aria-hidden', 'true');
      document.body.appendChild(flyer);
      this.flyer = flyer;
    }
    return this.flyer;
  }

  launch(
    request: PackagePriceFlightRequest,
    target: HTMLElement,
    onLand?: (text: string) => void,
  ): PackagePriceFlightHandle | null {
    this.activeSweep?.();
    if (!supportsPackagePriceFlight() || !document.body) return null;
    const { origin } = request;
    if (origin.width <= 0 || origin.height <= 0) return null;
    const targetRect = target.getBoundingClientRect();
    if (targetRect.width <= 0 || targetRect.height <= 0) return null;

    const flyer = this.getFlyer();
    flyer.textContent = request.text;
    const keyframes = buildPackagePriceFlightKeyframes(
      origin,
      targetRect,
      flyer.offsetWidth,
      flyer.offsetHeight,
    );
    const id = ++this.flightId;
    let resolveLanded!: () => void;
    const landed = new Promise<void>((resolve) => {
      resolveLanded = resolve;
    });
    let finished = false;
    let animation: Animation | null = null;

    const finish = (didLand: boolean) => {
      if (finished) return;
      finished = true;
      animation?.cancel();
      if (id === this.flightId) {
        this.activeSweep = null;
        flyer.style.opacity = '0';
        flyer.style.transform = OFFSCREEN_TRANSFORM;
        if (didLand) onLand?.(request.text);
      }
      resolveLanded();
    };
    const handle: PackagePriceFlightHandle = {
      landed,
      sweep: () => finish(false),
    };
    this.activeSweep = handle.sweep;
    flyer.style.opacity = '1';
    flyer.style.transform = String(keyframes[0].transform);

    try {
      animation = flyer.animate(keyframes, {
        duration: PACKAGE_PRICE_FLIGHT_MS,
        easing: 'linear',
        fill: 'forwards',
      });
      animation.onfinish = () => finish(true);
      animation.oncancel = () => finish(false);
    } catch {
      finish(false);
      return null;
    }
    return handle;
  }

  sweep(): void {
    this.activeSweep?.();
  }

  destroy(): void {
    this.flightId += 1;
    this.activeSweep?.();
    this.activeSweep = null;
    this.flyer?.remove();
    this.flyer = null;
  }
}
