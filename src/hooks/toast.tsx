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

const TOAST_LIFETIME_MS = 3000;
const TOAST_EXIT_MS = 260;

const STAMP_STYLES: Record<ToastType, { circle: string; bar: string; icon: ReactNode }> = {
  success: {
    circle: 'bg-amber-100 text-amber-700',
    bar: 'bg-amber-500',
    icon: <Check className="w-6 h-6 stroke-[2.5]" />,
  },
  error: {
    circle: 'bg-red-100 text-red-600',
    bar: 'bg-red-500',
    icon: <X className="w-6 h-6 stroke-[2.5]" />,
  },
  info: {
    circle: 'bg-blue-100 text-blue-600',
    bar: 'bg-blue-500',
    icon: <Info className="w-6 h-6 stroke-[2.5]" />,
  },
};

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toast, setToast] = useState<ToastState | null>(null);
  // Audit D8 (Phase 7, 2026-11-06): keep a ref to the active timeout
  // so a second toast within 3s doesn't get killed early by the first
  // toast's timer. Previously, each showToast() started a new 3s timer
  // without clearing the previous one — so the second toast could
  // disappear after only 0.1s if the first toast's timer fired.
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
    // Clear any existing timers before setting a new toast — both the
    // lifetime timer (D8 audit above) and a pending exit animation timer,
    // which would otherwise remove the fresh toast a moment later.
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
    }, TOAST_LIFETIME_MS);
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
      {/* Audit D8: toast presentation moved into the provider (was inline in App.tsx). */}
      {toast && (
        <div className="fixed top-4 left-4 right-4 z-[300] flex justify-center pointer-events-none">
          <div
            onClick={() => clearToast()}
            role="alert"
            dir="rtl"
            className={`toast-stamp pointer-events-auto max-w-md w-full bg-white border border-slate-200 rounded-[1.25rem] shadow-lg overflow-hidden text-center cursor-pointer ${toast.leaving ? 'toast-stamp-leaving' : ''}`}
          >
            <div className="px-5 pt-4 pb-3 flex flex-col items-center">
              <div
                className={`w-11 h-11 rounded-full flex items-center justify-center mb-2 ${STAMP_STYLES[toast.type].circle}`}
              >
                {STAMP_STYLES[toast.type].icon}
              </div>
              <p className="text-xs sm:text-sm font-bold text-slate-900 leading-relaxed break-words whitespace-normal">
                {toast.message}
              </p>
            </div>
            <div className="h-[3px] bg-slate-100">
              <div className={`h-full toast-stamp-life-bar ${STAMP_STYLES[toast.type].bar}`} />
            </div>
          </div>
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
