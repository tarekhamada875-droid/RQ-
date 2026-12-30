import React, { memo, useMemo } from 'react';
import { formatArabicDigits, getPlateParts } from '../../utils/plates';

interface LicensePlateKeyboardProps {
  /** sourceRect: the released key's bounding box — the fly-to-plate flight origin
   *  (owner spec 2026-12-02; release-trigger owner request 2026-12-04). */
  onKeyPress: (key: string, sourceRect?: DOMRect) => void;
  currentValue: string;
  compact?: boolean;
  /** Fired when a release hits a full half (5th digit / 5th letter). The plate host
   *  turns this into the full-section shake. Without it, blocked releases are silent no-ops. */
  onBlockedPress?: (type: 'n' | 'l') => void;
}

const NUMBERS = [
  ['1', '2', '3'],
  ['4', '5', '6'],
  ['7', '8', '9']
];
const LETTERS = [
  ['أ', 'ب', 'ج', 'د', 'ر'],
  ['س', 'ص', 'ط', 'ع', 'ف'],
  ['ق', 'ك', 'ل', 'م', 'ن'],
  ['ه', 'و', 'ي']
];

// Letters half holds up to 4 letters — EXACTLY what the keypad allowed before
// the fly-to-plate work (getCleanPlate caps letters at 4, plates.ts). The
// animation adds no new limits. Numbers stay at 4.
const LETTER_LIMIT = 4;

// Key-press flash: green background + white text for 120ms, applied with
// inline styles so the pressed button's className never changes (the
// keyboard's no-transition/no-shadow styling contract stays intact) and no
// React re-render is spent on a 120ms paint.
const FLASH_MS = 120;
const flashTimers = new WeakMap<HTMLElement, number>();
const flashKey = (el: HTMLElement) => {
  const prev = flashTimers.get(el);
  if (prev !== undefined) window.clearTimeout(prev);
  el.style.backgroundColor = '#059669';
  el.style.color = '#ffffff';
  el.style.borderColor = 'transparent';
  const timer = window.setTimeout(() => {
    el.style.backgroundColor = '';
    el.style.color = '';
    el.style.borderColor = '';
    flashTimers.delete(el);
  }, FLASH_MS);
  flashTimers.set(el, timer);
};

/* Release-triggered keys (owner request 2026-12-04): a key fires when the
 * finger/button is RELEASED (pointerup), not when the click event lands.
 * onClick stays as the fallback for physical keyboards (Enter/Space on a
 * focused key synthesizes a click) and for browsers without PointerEvent.
 * Browsers synthesize a click right after every pointerup — a timestamp map
 * swallows that click so one release can never fire the key twice. Entries
 * expire, so the fallback always re-arms for the next press. */
const RELEASE_SUPPRESS_MS = 500;
const releaseHandledUntil = new WeakMap<HTMLElement, number>();

interface KeyButtonProps {
  char: string;
  isNumber?: boolean;
  className?: string;
  isSelected: boolean;
  isDisabled: boolean;
  compact: boolean;
  onKeyPress: (key: string, sourceRect?: DOMRect) => void;
  onBlockedPress?: (type: 'n' | 'l') => void;
}

// KeyButton is defined at module scope (not inside the component) so its
// component type stays stable across renders. When it was defined inside,
// every keystroke created a new component type, causing React to unmount
// and remount all 14-19 keys — the single biggest source of typing lag.
const KeyButton = memo(({ char, isNumber, className = "", isSelected, isDisabled, compact, onKeyPress, onBlockedPress }: KeyButtonProps) => {
  const heightClass = compact
    ? 'h-8 sm:h-9 md:h-10'
    : 'h-11 sm:h-14 md:h-18 lg:h-22';

  const fontClass = compact
    ? (isNumber ? 'text-sm sm:text-base md:text-lg font-black' : 'text-base sm:text-lg md:text-xl font-black')
    : (isNumber ? 'text-2xl sm:text-3xl md:text-4xl lg:text-5xl font-black' : 'text-3xl sm:text-4xl md:text-5xl lg:text-6xl font-black');

  const fireKey = (el: HTMLElement) => {
    if (isDisabled) {
      // Full half: the release is blocked — the host shakes that plate half.
      if (onBlockedPress) onBlockedPress(isNumber ? 'n' : 'l');
      return;
    }
    flashKey(el);
    onKeyPress(char, el.getBoundingClientRect());
  };

  return (
    <button
      type="button"
      aria-label={isNumber ? `رقم ${formatArabicDigits(char)}` : `حرف ${char}`}
      onPointerUp={(e) => {
        // The release event (owner request 2026-12-04: fly when the finger
        // lifts). Primary pointer only — touch, pen tip, left mouse button;
        // a right-button release is not a key press.
        if (typeof e.button === 'number' && e.button !== 0) return;
        releaseHandledUntil.set(e.currentTarget, Date.now() + RELEASE_SUPPRESS_MS);
        fireKey(e.currentTarget);
      }}
      onClick={(e) => {
        e.preventDefault();
        const until = releaseHandledUntil.get(e.currentTarget);
        if (until !== undefined && Date.now() < until) {
          // This click was synthesized right after a pointerup that already
          // fired the key — swallow it so the release fires exactly once.
          return;
        }
        fireKey(e.currentTarget);
      }}
      className={`${heightClass} w-full flex items-center justify-center touch-manipulation tactile-press select-none focus-visible:ring-2 focus-visible:ring-[#16A34A] ${fontClass} ${
        isSelected
          ? 'bg-[#12813C] text-white z-10 border-transparent rounded-lg'
          : 'bg-white dark:bg-slate-800/90 text-slate-900 dark:text-slate-100 active:bg-slate-100 dark:active:bg-slate-700 border-[0.5px] border-slate-200 dark:border-slate-700/60'
      } ${isDisabled ? 'opacity-25 cursor-not-allowed' : 'opacity-100'} ${className}`}
    >
      {isNumber ? formatArabicDigits(char) : char}
    </button>
  );
});

KeyButton.displayName = 'KeyButton';

export const LicensePlateKeyboard: React.FC<LicensePlateKeyboardProps> = memo(({
  onKeyPress,
  currentValue,
  compact = false,
  onBlockedPress
}) => {
  // Compute counts once per render instead of running regex inside each key.
  const { numbersCount, lettersCount } = useMemo(() => {
    const parts = getPlateParts(currentValue);
    return { numbersCount: parts.numbers.length, lettersCount: parts.letters.length };
  }, [currentValue]);

  const renderKey = (char: string, isNumber: boolean) => {
    const isSelected = currentValue.includes(char);
    const isNumberLimitReached = isNumber && numbersCount >= 4 && !isSelected;
    const isLetterLimitReached = !isNumber && lettersCount >= LETTER_LIMIT && !isSelected;
    return (
      <KeyButton
        key={char}
        char={char}
        isNumber={isNumber}
        isSelected={isSelected}
        isDisabled={isNumberLimitReached || isLetterLimitReached}
        compact={compact}
        onKeyPress={onKeyPress}
        onBlockedPress={onBlockedPress}
      />
    );
  };

  return (
    <div
      className={`flex flex-col bg-slate-100 dark:bg-slate-900 overflow-hidden select-none touch-none ${
        compact
          ? 'rounded-xl border border-slate-300 dark:border-slate-800 mt-1'
          : 'rounded-2xl md:rounded-[2rem] border-2 border-slate-300 dark:border-slate-800 mt-2'
      }`}
      dir="rtl"
    >
      {/* Numbers Section */}
      <div className="flex flex-col">
        {NUMBERS.map((row, rowIdx) => (
          <div key={rowIdx} className="grid grid-cols-3" dir="ltr">
            {row.map((num) => renderKey(num, true))}
          </div>
        ))}
      </div>

      {/* Middle Divider */}
      <div className="h-1 bg-slate-300/80 dark:bg-slate-800" />

      {/* Letters Section */}
      <div className="flex flex-col">
        {LETTERS.map((row, rowIdx) => (
          <div key={rowIdx} className={`grid ${row.length === 5 ? 'grid-cols-5' : 'grid-cols-3'}`}>
            {row.map((char) => renderKey(char, false))}
          </div>
        ))}
      </div>
    </div>
  );
});
