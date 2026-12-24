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

export const PACKAGE_PRICE_FLIGHT_MS = 3000;
export const PACKAGE_PRICE_FLIGHT_SCALE = 10;

const supportsPackagePriceFlight = (): boolean =>
  typeof document !== 'undefined'
  && typeof HTMLElement !== 'undefined'
  && typeof HTMLElement.prototype.animate === 'function';

export function launchPackagePriceFlight(
  request: PackagePriceFlightRequest,
  target: HTMLElement,
): PackagePriceFlightHandle | null {
  if (!supportsPackagePriceFlight()) return null;
  const { origin } = request;
  if (origin.width <= 0 || origin.height <= 0) return null;
  const targetRect = target.getBoundingClientRect();
  if (targetRect.width <= 0 || targetRect.height <= 0) return null;

  const element = document.createElement('span');
  element.dataset.rqPackagePriceFlight = 'true';
  element.setAttribute('aria-hidden', 'true');
  element.textContent = request.text;
  element.style.cssText = [
    'position:fixed',
    `left:${origin.left}px`,
    `top:${origin.top}px`,
    `width:${origin.width}px`,
    `height:${origin.height}px`,
    'display:flex',
    'align-items:center',
    'justify-content:center',
    'pointer-events:none',
    'z-index:120',
    'color:#12783c',
    'font-weight:800',
    'font-variant-numeric:tabular-nums',
    'white-space:nowrap',
    'line-height:1',
    'transform-origin:50% 50%',
    `font-size:${Math.max(16, origin.height * 0.8)}px`,
  ].join(';');
  document.body.appendChild(element);

  let resolveLanded!: () => void;
  const landed = new Promise<void>((resolve) => {
    resolveLanded = resolve;
  });
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    element.remove();
    resolveLanded();
  };

  const deltaX = targetRect.left + targetRect.width / 2 - origin.left - origin.width / 2;
  const deltaY = targetRect.top + targetRect.height / 2 - origin.top - origin.height / 2;

  try {
    const animation = element.animate(
      [
        { transform: 'translate3d(0,0,0) scale(1)', opacity: 1 },
        {
          transform: `translate3d(${deltaX * 0.08}px,${deltaY * 0.08 - 12}px,0) scale(${PACKAGE_PRICE_FLIGHT_SCALE})`,
          opacity: 1,
          offset: 0.12,
        },
        {
          transform: `translate3d(${deltaX * 0.82}px,${deltaY * 0.82 - 24}px,0) scale(${PACKAGE_PRICE_FLIGHT_SCALE})`,
          opacity: 1,
          offset: 0.72,
        },
        {
          transform: `translate3d(${deltaX}px,${deltaY}px,0) scale(1)`,
          opacity: 1,
          offset: 0.92,
        },
        { transform: `translate3d(${deltaX}px,${deltaY}px,0) scale(1)`, opacity: 0 },
      ],
      {
        duration: PACKAGE_PRICE_FLIGHT_MS,
        easing: 'cubic-bezier(0.33, 1, 0.68, 1)',
        fill: 'forwards',
      },
    );
    animation.onfinish = finish;
    animation.oncancel = finish;
  } catch {
    finish();
  }

  return { landed, sweep: finish };
}
