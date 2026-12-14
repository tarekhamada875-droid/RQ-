/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { memo, useCallback, useDeferredValue } from 'react';
import { ChevronRight, Delete } from 'lucide-react';
import { Spinner } from '../ui/Spinner';
import { normalizeDigits } from '../../utils/plates';

interface LoginViewProps {
  loginPhone: string;
  setLoginPhone: (phone: string) => void;
  handleGarageLogin: () => Promise<void>;
  isLoading: boolean;
  closeKeyboard: () => void;
}

// Server-side PINs are 5 digits (new format) or 8 (legacy credentials that
// must keep working), so the keypad never needs more than 8. The old cap of
// 10 let people type PINs no account could ever have.
const MAX_PIN_LENGTH = 8;

export const LoginView: React.FC<LoginViewProps> = memo(({
  loginPhone,
  setLoginPhone,
  handleGarageLogin,
  isLoading,
  closeKeyboard,
}) => {
  const cleanPin = normalizeDigits(loginPhone || '').replace(/\D/g, '');
  // PERF (audit 2026-11-08): deferred so PIN display + badge don't block
  // the next keystroke. The state itself (loginPhone) updates instantly
  // for the parent's submit handler; only the display is deferred.
  const deferredPin = useDeferredValue(cleanPin);

  const handleKeyPress = useCallback((key: string) => {
    if (isLoading) return;
    if (cleanPin.length < MAX_PIN_LENGTH) {
      setLoginPhone(cleanPin + key);
    }
  }, [isLoading, cleanPin, setLoginPhone]);

  const handleDelete = useCallback(() => {
    if (isLoading) return;
    setLoginPhone(cleanPin.slice(0, -1));
  }, [isLoading, cleanPin, setLoginPhone]);

  const handleClearAll = useCallback(() => {
    if (isLoading) return;
    setLoginPhone('');
  }, [isLoading, setLoginPhone]);

  // Support physical keyboard / numpad / barcode scanner
  React.useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isLoading) return;
      if (e.key >= '0' && e.key <= '9') {
        if (cleanPin.length < MAX_PIN_LENGTH) {
          setLoginPhone(cleanPin + e.key);
        }
      } else if (e.key === 'Backspace') {
        setLoginPhone(cleanPin.slice(0, -1));
      } else if (e.key === 'Enter' && cleanPin.length > 0) {
        handleGarageLogin();
      } else if (e.key === 'Escape') {
        setLoginPhone('');
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isLoading, cleanPin, setLoginPhone, handleGarageLogin]);

  return (
    <div 
      className="h-screen w-full bg-[#faf9f6] dark:bg-slate-950 flex flex-col items-center justify-center p-4 sm:p-8 md:p-12 font-sans relative overflow-hidden" 
      dir="rtl"
      onClick={closeKeyboard}
    >
      <div 
        onClick={(e) => e.stopPropagation()}
        className="relative bg-white dark:bg-slate-900 w-full max-w-sm sm:max-w-md md:max-w-lg rounded-2xl pt-6 pb-8 sm:pt-8 sm:pb-10 px-5 sm:px-8 border border-slate-100 dark:border-slate-800/80 elev-panel overflow-hidden"
      >
        {/* Central Display: Authentic Egyptian License Plate Design */}
        <div className="mb-5 sm:mb-7 select-none" dir="ltr">
          <div className="relative w-full max-w-[320px] sm:max-w-[380px] mx-auto bg-white dark:bg-slate-900 border-[3px] border-slate-900 dark:border-slate-700 rounded-2xl overflow-hidden flex flex-col">
            {/* Top Bar - Standard Egyptian Blue */}
            <div className="h-7 sm:h-8 bg-[#0057b7] text-white flex items-center justify-center px-3 sm:px-4 font-black border-b border-slate-900/10 relative">
              {/* Integrated Live Digit Counter Badge */}
              {deferredPin.length > 0 ? (
                <div 
                  className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-white/20 text-white shadow-xs "
                  dir="rtl"
                >
                  <span className="font-mono font-black text-xs text-white">
                    {deferredPin.length}
                  </span>
                  <span className="font-sans font-medium text-[10px] text-blue-100">
                    {deferredPin.length === 1 ? 'رقم' : deferredPin.length === 2 ? 'رقمان' : deferredPin.length <= MAX_PIN_LENGTH ? 'أرقام' : 'رقم'}
                  </span>
                </div>
              ) : (
                <span className="text-[10px] text-blue-200/60 font-sans tracking-wide">
                  {/* Empty plate text */}
                </span>
              )}
            </div>

            {/* Plate Interior: Monospace Egyptian PIN Numbers */}
            <div className="h-20 sm:h-24 bg-[#fcfcfc] dark:bg-slate-900/90 flex items-center justify-center px-4 relative">
              {deferredPin.length > 0 ? (
                <span className="font-mono font-black text-3xl sm:text-4xl md:text-5xl text-slate-900 dark:text-slate-100 tracking-[0.25em] antialiased">
                  {deferredPin}
                </span>
              ) : (
                <span className="text-slate-400 dark:text-slate-600 text-sm sm:text-base font-bold tracking-normal font-sans" dir="rtl">
                  أدخل الرمز السري...
                </span>
              )}

              {/* Blinking Cursor Indicator when active */}
              {deferredPin.length > 0 && deferredPin.length < MAX_PIN_LENGTH && !isLoading && (
                <span className="inline-block w-1 h-7 sm:h-8 bg-[#0057b7] ml-1 rounded-full" />
              )}
            </div>
          </div>
        </div>

        {/* Keypad */}
        <div className={`grid grid-cols-3 gap-2 sm:gap-3 ${isLoading ? 'opacity-40 pointer-events-none' : ''}`} dir="ltr">
          {[1, 2, 3, 4, 5, 6, 7, 8, 9].map((num) => (
            <button
              key={num}
              disabled={isLoading}
              onClick={() => handleKeyPress(num.toString())}
              className="h-12 sm:h-16 rounded-xl bg-slate-50/70 dark:bg-slate-800/40 border border-slate-200/80 dark:border-slate-800/60 text-xl sm:text-2xl font-bold font-mono text-slate-800 dark:text-slate-200 active:bg-slate-200 dark:active:bg-slate-700 outline-none disabled:pointer-events-none flex items-center justify-center select-none touch-manipulation "
            >
              {num}
            </button>
          ))}
          <button
            disabled={isLoading || deferredPin.length === 0}
            onClick={handleClearAll}
            className="h-12 sm:h-16 rounded-xl bg-rose-500/10 dark:bg-rose-500/15 border border-rose-500/30 text-rose-600 dark:text-rose-400 font-black text-xs sm:text-sm outline-none disabled:opacity-40 disabled:pointer-events-none flex items-center justify-center select-none touch-manipulation shadow-xs"
          >
            مسح الكل
          </button>
          <button
            disabled={isLoading}
            onClick={() => handleKeyPress('0')}
            className="h-12 sm:h-16 rounded-xl bg-slate-50/70 dark:bg-slate-800/40 border border-slate-200/80 dark:border-slate-800/60 text-xl sm:text-2xl font-bold font-mono text-slate-800 dark:text-slate-200 active:bg-slate-200 dark:active:bg-slate-700 outline-none disabled:pointer-events-none flex items-center justify-center select-none touch-manipulation "
          >
            0
          </button>
          <button
            disabled={isLoading || deferredPin.length === 0}
            onClick={handleDelete}
            className="h-12 sm:h-16 rounded-xl bg-amber-500/10 dark:bg-amber-500/15 border border-amber-500/30 text-amber-600 dark:text-amber-400 flex items-center justify-center active:bg-amber-500/30 outline-none disabled:opacity-40 disabled:pointer-events-none select-none touch-manipulation shadow-xs"
          >
            <Delete className="w-5 h-5 sm:w-6 sm:h-6 text-amber-600 dark:text-amber-400" />
          </button>
        </div>

        {/* Action Button */}
        <button 
          onClick={() => handleGarageLogin()}
          disabled={isLoading || cleanPin.length === 0}
          className="w-full bg-[#0057b7] hover:bg-[#004494] text-white py-3.5 sm:py-4 rounded-xl font-bold text-base sm:text-lg disabled:opacity-40 disabled:grayscale flex items-center justify-center mt-5 sm:mt-6 outline-none shadow-sm "
        >
          {isLoading ? (
            <div className="flex items-center gap-2">
              <Spinner className="w-5 h-5 border-current" />
              <span className="text-sm sm:text-base font-bold">جاري التحقق من الرمز...</span>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <span>تسجيل الدخول</span>
              <ChevronRight className="w-5 h-5 rotate-180" />
            </div>
          )}
        </button>


      </div>

      {/* Brand Footer */}
      <div className="absolute bottom-4 left-0 right-0 flex items-center justify-center gap-3 select-none text-slate-400 dark:text-slate-500 font-bold text-[10px] tracking-wider uppercase">
        <div className="h-[1px] w-8 bg-gradient-to-l from-transparent to-slate-200 dark:to-slate-800" />
        <span className="brand-shimmer-text">أرق لتطوير البرمجيات</span>
        <div className="h-[1px] w-8 bg-gradient-to-r from-transparent to-slate-200 dark:to-slate-800" />
      </div>
    </div>
  );
});
