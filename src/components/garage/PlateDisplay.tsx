import React from 'react';
import { formatArabicDigits, getPlateParts } from '../../utils/plates';
import { LET_CHAR_CLASSES, LET_SLOTS, NUM_CHAR_CLASSES, NUM_SLOTS } from './ghostFlight';

interface PlateDisplayProps {
  plateParts: ReturnType<typeof getPlateParts>;
  hiddenSlots: Set<string>;
  isInputFocused: boolean;
  isPlateValid: boolean;
  onActivate: () => void;
  plateCardRef: React.RefObject<HTMLDivElement | null>;
  numHalfRef: React.RefObject<HTMLDivElement | null>;
  letHalfRef: React.RefObject<HTMLDivElement | null>;
  slotRefs: React.RefObject<Record<string, HTMLDivElement | null>>;
}

export const PlateDisplay = ({
  plateParts,
  hiddenSlots,
  isInputFocused,
  isPlateValid,
  onActivate,
  plateCardRef,
  numHalfRef,
  letHalfRef,
  slotRefs,
}: PlateDisplayProps) => (
  <div className="relative h-28 sm:h-36 md:h-52 lg:h-60 overflow-hidden cursor-pointer" onClick={onActivate}>
    <span id="registration-plate-input-description" className="sr-only">
      استخدم لوحة المفاتيح الظاهرة لإدخال أحرف وأرقام اللوحة المصرية.
    </span>

    <div ref={plateCardRef} className={`absolute inset-0 w-full h-full bg-white rounded-xl overflow-hidden flex flex-col z-10 ${
      isInputFocused ? 'border-[3px] ring-2 ring-blue-500/20' : 'border-2 md:border-[3px]'
    } ${isPlateValid ? 'border-amber-600' : 'border-slate-900'}`} dir="ltr" role="textbox" aria-label="رقم لوحة السيارة" aria-describedby="registration-plate-input-description">
      <div className="flex items-center justify-between px-3 sm:px-6 font-black bg-[#0057b7] text-white shrink-0 h-8 sm:h-11 md:h-14 border-b-2 border-slate-900/20 select-none">
        <div className="flex items-center gap-2">
          <span className="w-2.5 h-2.5 sm:w-3.5 sm:h-3.5 rounded-full bg-gradient-to-tr from-slate-400 to-slate-100 border border-slate-600/40 inline-block" />
        </div>

        <div className="flex items-center gap-2">
          <span className="w-2.5 h-2.5 sm:w-3.5 sm:h-3.5 rounded-full bg-gradient-to-tr from-slate-400 to-slate-100 border border-slate-600/40 inline-block" />
        </div>
      </div>

      <div className="flex-1 flex items-stretch justify-between bg-[#ffffff] overflow-hidden">
        <div ref={numHalfRef} className="flex-1 h-full min-w-0 grid grid-cols-4 gap-1 px-2 sm:px-3 items-center">
          {Array.from({ length: NUM_SLOTS }, (_, i) => {
            const slotKey = `n${i}`;
            const ch = !hiddenSlots.has(slotKey) && plateParts.numbers[i]
              ? formatArabicDigits(plateParts.numbers[i]) : '';
            return (
              <div
                key={slotKey}
                data-slot={slotKey}
                ref={(el) => { slotRefs.current[slotKey] = el; }}
                className="h-3/4 min-h-0 flex items-center justify-center border-b-2 border-slate-200 dark:border-slate-700"
              >
                {ch ? <span className={`inline-block select-none text-slate-950 ${NUM_CHAR_CLASSES}`}>{ch}</span> : null}
              </div>
            );
          })}
        </div>

        <div className="w-[2px] md:w-[3px] h-[70%] bg-slate-300 rounded-full self-center shrink-0" />

        <div ref={letHalfRef} dir="rtl" className="flex-1 h-full min-w-0 grid grid-cols-4 gap-1 px-2 sm:px-3 items-center">
          {Array.from({ length: LET_SLOTS }, (_, i) => {
            const slotKey = `l${i}`;
            const ch = !hiddenSlots.has(slotKey) ? plateParts.letters[i] || '' : '';
            return (
              <div
                key={slotKey}
                data-slot={slotKey}
                ref={(el) => { slotRefs.current[slotKey] = el; }}
                className="h-3/4 min-h-0 flex items-center justify-center border-b-2 border-slate-200 dark:border-slate-700"
              >
                {ch ? <span className={`inline-block select-none text-slate-950 ${LET_CHAR_CLASSES}`}>{ch}</span> : null}
              </div>
            );
          })}
        </div>
      </div>

      {isInputFocused && (
        <div className="absolute bottom-1.5 md:bottom-3 left-1/2 -translate-x-1/2 w-12 md:w-20 h-1 md:h-1.5 bg-blue-600 rounded-full" />
      )}
    </div>
  </div>
);
