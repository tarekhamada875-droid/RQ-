import React from 'react';
import { FileText, LogOut, Moon, Settings as SettingsIcon, Sun, Users } from 'lucide-react';

interface DelegateHeaderProps {
  settingsRef: React.RefObject<HTMLDivElement | null>;
  showSettings: boolean;
  theme: 'light' | 'dark';
  onToggleSettings: () => void;
  onCloseSettings: () => void;
  onSelectTheme: (theme: 'light' | 'dark') => void;
  onShowTerms: () => void;
  onLogout: () => void;
}

export const DelegateHeader = ({
  settingsRef,
  showSettings,
  theme,
  onToggleSettings,
  onCloseSettings,
  onSelectTheme,
  onShowTerms,
  onLogout,
}: DelegateHeaderProps) => (
  <header className="bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-4 sm:px-6 py-3 sticky top-0 z-40 ">
    <div className="max-w-4xl mx-auto flex justify-between items-center">
      <div className="flex items-center gap-2.5">
        <div className="w-9 h-9 bg-amber-500/15 border border-amber-500/30 text-amber-500 dark:text-amber-400 rounded-xl flex items-center justify-center">
          <Users className="w-5 h-5" />
        </div>
        <h1 className="text-base sm:text-lg font-black text-slate-900 dark:text-white leading-none">لوحة المندوب</h1>
      </div>

      <div className="relative" ref={settingsRef}>
        <button
          onClick={onToggleSettings}
          className={`w-10 h-10 rounded-xl flex items-center justify-center outline-none border ${showSettings ? 'bg-slate-100 dark:bg-slate-800 border-slate-300 dark:border-slate-700' : 'bg-slate-50 dark:bg-slate-900 border-slate-200 dark:border-slate-800'}`}
          aria-label="الإعدادات"
        >
          <SettingsIcon className="w-5 h-5 text-slate-600 dark:text-slate-400" />
        </button>

        {showSettings && (
          <>
            <div
              className="fixed inset-0 z-40 bg-slate-900/10 dark:bg-black/35"
              onClick={onCloseSettings}
            />

            <div className="absolute top-12 left-0 w-56 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl z-50 overflow-hidden ">
              <div className="p-3.5 flex flex-col gap-2">
                <span className="font-bold text-xs text-slate-400 dark:text-slate-500 pr-1 select-none text-right">وضع الشاشة:</span>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => onSelectTheme('light')}
                    className={`flex-1 flex items-center justify-center gap-1.5 py-2 px-2.5 rounded-xl border outline-none font-bold text-xs ${
                      theme === 'light'
                        ? 'bg-amber-500 border-amber-500 text-slate-950 font-black'
                        : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    <Sun className="w-3.5 h-3.5" />
                    <span>النهاري</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => onSelectTheme('dark')}
                    className={`flex-1 flex items-center justify-center gap-1.5 py-2 px-2.5 rounded-xl border outline-none font-bold text-xs ${
                      theme === 'dark'
                        ? 'bg-amber-500 border-amber-500 text-slate-950 font-black'
                        : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    <Moon className="w-3.5 h-3.5" />
                    <span>الليلي</span>
                  </button>
                </div>
              </div>

              <div className="p-2 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={onShowTerms}
                  className="w-full flex items-center gap-2.5 px-3 py-2 text-right text-slate-700 dark:text-slate-300 rounded-xl font-bold text-xs cursor-pointer"
                >
                  <FileText className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                  <span>الشروط والأحكام</span>
                </button>
              </div>

              <div className="p-2 border-t border-slate-100 dark:border-slate-800">
                <button
                  onClick={onLogout}
                  className="w-full flex items-center gap-2.5 px-3 py-2.5 text-right text-red-600 dark:text-red-400 rounded-xl font-bold text-xs"
                >
                  <LogOut className="w-4 h-4 rotate-180" />
                  <span>تسجيل الخروج</span>
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  </header>
);
