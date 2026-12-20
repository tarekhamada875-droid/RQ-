/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { memo } from 'react';

export type TachometerPinStatus = 'idle' | 'ok' | 'bad';

interface TachometerPinProps {
  pin: string;
  status: TachometerPinStatus;
}

const DIAL_START_ANGLE = 135;
const ANGLE_PER_DIGIT = 30;
const NEEDLE_REST_ROTATION = 225;
const MAX_SLOTS = 8;
const MIN_SLOTS = 5;

function polar(radius: number, angleDeg: number) {
  const rad = (angleDeg * Math.PI) / 180;
  return { x: 50 + radius * Math.cos(rad), y: 50 + radius * Math.sin(rad) };
}

const NUMERALS = Array.from({ length: 10 }, (_, n) => ({
  n,
  ...polar(30, DIAL_START_ANGLE + n * ANGLE_PER_DIGIT),
}));

interface TachometerGaugeProps {
  digit: string | null;
  status: TachometerPinStatus;
  widthClass: string;
}

const TachometerGauge = memo(function TachometerGauge({ digit, status, widthClass }: TachometerGaugeProps) {
  const value = digit === null ? 0 : Number(digit);
  const rotation = NEEDLE_REST_ROTATION + value * ANGLE_PER_DIGIT;
  const needleColor = status === 'ok' ? '#22c55e' : status === 'bad' ? '#ef4444' : '#f87171';
  const active = digit !== null;

  return (
    <div className="flex flex-col items-center gap-1" data-testid="tach-gauge" data-digit={digit ?? ''}>
      <svg viewBox="0 0 100 100" className={widthClass} aria-hidden="true">
        <path
          d="M 21.72 78.28 A 40 40 0 1 1 78.28 78.28"
          fill="none"
          stroke="#374151"
          strokeWidth="6"
          strokeLinecap="round"
        />
        <g
          style={{
            transform: `rotate(${rotation}deg)`,
            transformOrigin: '50px 50px',
            transition: 'transform 450ms cubic-bezier(0.2, 1.4, 0.4, 1)',
          }}
        >
          <line x1="50" y1="50" x2="50" y2="27" stroke={needleColor} strokeWidth="4" strokeLinecap="round" />
        </g>
        {NUMERALS.map(({ n, x, y }) => (
          <text
            key={n}
            x={x}
            y={y}
            textAnchor="middle"
            dominantBaseline="central"
            fontSize="12"
            fill={active ? '#e5e7eb' : '#6b7280'}
          >
            {n}
          </text>
        ))}
        <circle cx="50" cy="50" r="5" fill="#e5e7eb" />
      </svg>
      <div
        className={`min-w-[1.5rem] rounded-md border px-1 py-0.5 text-center text-sm font-bold tabular-nums ${
          active
            ? 'border-slate-500 bg-slate-900 text-white'
            : 'border-slate-800 bg-slate-950 text-slate-600'
        }`}
      >
        {digit ?? '–'}
      </div>
    </div>
  );
});

export const TachometerPin = memo(function TachometerPin({ pin, status }: TachometerPinProps) {
  const slotCount = Math.max(MIN_SLOTS, Math.min(pin.length, MAX_SLOTS));
  const widthClass = slotCount <= 5 ? 'w-14' : slotCount <= 7 ? 'w-10' : 'w-9';

  return (
    <div>
      <div
        data-testid="tachometer-pin"
        data-status={status}
        className={`flex items-start justify-center gap-1.5 rounded-2xl border bg-slate-950 p-3 ${
          status === 'ok'
            ? 'border-green-500'
            : status === 'bad'
              ? 'border-red-500 tachometer-shake'
              : 'border-slate-700'
        }`}
      >
        {Array.from({ length: slotCount }, (_, i) => (
          <TachometerGauge key={i} digit={pin[i] ?? null} status={status} widthClass={widthClass} />
        ))}
      </div>
    </div>
  );
});
