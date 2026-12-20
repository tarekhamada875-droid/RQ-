/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { memo, useCallback, useDeferredValue, useEffect, useState } from 'react';
import { ChevronRight, Delete } from 'lucide-react';
import { Spinner } from '../ui/Spinner';
import { normalizeDigits } from '../../utils/plates';
import { TachometerPin, type TachometerPinStatus } from './TachometerPin';

interface LoginViewProps {
  loginPhone: string;
  setLoginPhone: (phone: string) => void;
  handleGarageLogin: (overrideInput?: string, onVerified?: () => void) => Promise<'ok' | 'bad'>;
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
  const deferredPin = useDeferredValue(cleanPin);
  const [tacStatus, setTacStatus] = useState<TachometerPinStatus>('idle');

  useEffect(() => {
    setTacStatus('idle');
  }, [cleanPin]);

  const handleLogin = useCallback(async () => {
    if (isLoading || cleanPin.length === 0) return;
    const result = await handleGarageLogin(undefined, () => setTacStatus('ok'));
    if (result === 'bad') setTacStatus('bad');
  }, [isLoading, cleanPin.length, handleGarageLogin]);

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
        void handleLogin();
      } else if (e.key === 'Escape') {
        setLoginPhone('');
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isLoading, cleanPin, setLoginPhone, handleLogin]);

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
        {/* Central Display: one tachometer gauge per PIN digit */}
        <div className="mb-5 sm:mb-7" dir="ltr">
          <div className="flex justify-center">
            <TachometerPin pin={deferredPin} status={tacStatus} />
          </div>
          {deferredPin.length === 0 && (
            <p className="mt-2 text-center text-sm font-bold text-slate-400 dark:text-slate-600" dir="rtl">
              أدخل الرمز السري...
            </p>
          )}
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
          onClick={() => { void handleLogin(); }}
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
