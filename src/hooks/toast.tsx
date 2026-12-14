import {
  createContext,
  useCallback,
  useContext,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { Check, Info, X } from 'lucide-react';
import { soundManager } from '../utils/sounds';

const ToastContext = createContext<ToastContextValue | null>(null);

type ToastType = 'success' | 'error' | 'info';

interface ToastState {
  message: string;
  type: ToastType;
  leaving: boolean;
}

interface ToastContextValue {
  showToast: (message: string, type?: ToastType) => void;
  toast: ToastState | null;
  clearToast: () => void;
}

// Owner pick 2026-12-14 (notification system ٤, "big moment"): every
// notification flashes the whole screen once with a giant status icon.
// Success is a quick blink; error and info stay longer because their
// messages carry instructions the user must read.
const FLASH_LIFETIME_MS: Record<ToastType, number> = {
  success: 1200,
  info: 2000,
  error: 2800,
};
const TOAST_EXIT_MS = 180;

const FLASH_STYLES: Record<ToastType, { backdrop: string; circle: string; icon: ReactNode }> = {
  success: {
    backdrop: 'bg-[rgba(240,253,244,0.95)] dark:bg-[rgba(5,30,18,0.94)]',
    circle: 'bg-green-600',
    icon: <Check className="w-9 h-9 stroke-[2.5]" />,
  },
  error: {
    backdrop: 'bg-[rgba(254,242,242,0.95)] dark:bg-[rgba(45,7,7,0.94)]',
    circle: 'bg-red-600',
    icon: <X className="w-9 h-9 stroke-[2.5]" />,
  },
  info: {
    backdrop: 'bg-[rgba(239,246,255,0.95)] dark:bg-[rgba(8,25,55,0.94)]',
    circle: 'bg-blue-600',
    icon: <Info className="w-9 h-9 stroke-[2.5]" />,
  },
};

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toast, setToast] = useState<ToastState | null>(null);
  // Audit D8 (Phase 7, 2026-11-06): keep a ref to the active timeout
  // so a second toast within its lifetime doesn't get killed early by
  // the first toast's timer.
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const exitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const beginDismiss = useCallback(() => {
    setToast(prev => (prev && !prev.leaving ? { ...prev, leaving: true } : prev));
    if (exitTimerRef.current) clearTimeout(exitTimerRef.current);
    exitTimerRef.current = setTimeout(() => {
      exitTimerRef.current = null;
      setToast(null);
    }, TOAST_EXIT_MS);
  }, []);

  const showToast = useCallback((message: string, type: ToastType = 'success') => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
    }
    if (exitTimerRef.current) {
      clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
    // Audit finding 8 (owner-approved 2026-12-13): every error toast is
    // audible, not just the vehicle-operations failures. Success stays
    // silent (check-in/out already play their own sounds) and info stays
    // silent by design — one consistent rule: red = sound.
    if (type === 'error') soundManager.play('error');
    setToast({ message, type, leaving: false });
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      beginDismiss();
    }, FLASH_LIFETIME_MS[type]);
  }, [beginDismiss]);

  const clearToast = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    beginDismiss();
  }, [beginDismiss]);

  return (
    <ToastContext.Provider value={{ showToast, toast, clearToast }}>
      {children}
      {toast && (
        <div
          onClick={() => clearToast()}
          role="alert"
          dir="rtl"
          className={`toast-flash fixed inset-0 z-[300] flex flex-col items-center justify-center gap-5 cursor-pointer select-none ${FLASH_STYLES[toast.type].backdrop} ${toast.leaving ? 'toast-flash-leaving' : ''}`}
        >
          <div
            className={`toast-flash-icon w-20 h-20 rounded-full flex items-center justify-center text-white shadow-lg ${FLASH_STYLES[toast.type].circle}`}
          >
            {FLASH_STYLES[toast.type].icon}
          </div>
          <p className="max-w-xs sm:max-w-md text-center px-6 text-sm sm:text-base font-black text-slate-900 dark:text-white leading-relaxed break-words whitespace-normal">
            {toast.message}
          </p>
        </div>
      )}
    </ToastContext.Provider>
  );
}

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast must be used within ToastProvider');
  return ctx;
}
