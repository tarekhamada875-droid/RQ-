import React from 'react';
import {
  Shield,
  MoreVertical,
  X,
  Sliders,
  LogOut,
  ChevronRight,
  RefreshCw
} from 'lucide-react';

interface AdminHeaderProps {
  activeTab: string;
  setActiveTab: (tab: any) => void;
  showMenu: boolean;
  setShowMenu: (show: boolean) => void;
  onOpenAppearanceSettings: () => void;
  onOpenConfigSync: () => void;
  onLogout: () => void;
  menuRef: React.RefObject<HTMLDivElement | null>;
}

export const AdminHeader: React.FC<AdminHeaderProps> = ({
  activeTab,
  setActiveTab,
  showMenu,
  setShowMenu,
  onOpenAppearanceSettings,
  onOpenConfigSync,
  onLogout,
  menuRef,
}) => {
  const handleBack = () => {
    // All settings tabs live under catalog_settings in the sidebar, so the
    // header back must match the in-page back (wallet, credit-rate and
    // income used to jump to 'garages' instead).
    if (['admin-pin', 'active_sessions', 'wallet_settings', 'credit_rate_settings', 'income', 'packages'].includes(activeTab)) {
      setActiveTab('catalog_settings');
    } else {
      setActiveTab('garages');
    }
  };

  return (
    <>
      <header className="bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-4 py-1 w-full shrink-0 elev-panel">
        <div className="max-w-7xl mx-auto flex justify-between items-center">
          <div className="flex items-center gap-2.5">
            {activeTab !== 'garages' && (
              <button 
                type="button"
                onTouchEnd={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  handleBack();
                }}
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  handleBack();
                }}
                className="flex items-center justify-center w-8 h-8 bg-slate-900 dark:bg-amber-400 text-amber-400 dark:text-slate-950 rounded-lg outline-none cursor-pointer shrink-0"
                title={'رجوع'}
              >
                <ChevronRight className={`w-4 h-4 text-amber-400 dark:text-slate-950 stroke-[3.5] `} />
              </button>
            )}
            <div className="hidden sm:flex w-8 h-8 bg-slate-900 dark:bg-slate-800 rounded-lg items-center justify-center text-white">
              <Shield className="w-4 h-4 stroke-[3]" />
            </div>
            <h1 className="text-sm font-bold text-slate-900 dark:text-white tracking-tight leading-tight">
              {'لوحة تحكم النظام'}
            </h1>
          </div>
          <div className="flex items-center gap-2.5 relative" ref={menuRef}>
            <button 
              onClick={() => setShowMenu(!showMenu)}
              className={`w-8 h-8 rounded-lg flex items-center justify-center outline-none border-2 ${
                showMenu 
                  ? 'bg-amber-100 dark:bg-amber-950/40 border-amber-300 dark:border-amber-700/80 text-amber-600 dark:text-amber-400'
                  : 'bg-amber-50/30 dark:bg-amber-950/10 border-amber-100/50 dark:border-amber-900/50 text-amber-600 dark:text-amber-400'
              }`}
            >
              <MoreVertical className="w-4 h-4 stroke-[3]" />
            </button>

            {showMenu && (
              <>
                <div 
                  onClick={() => setShowMenu(false)}
                  className="fixed inset-0 bg-slate-900/40 dark:bg-slate-950/70 z-50 pointer-events-auto"
                />
                
                <div 
                  className="fixed top-4 bottom-3 left-3 w-[290px] xs:w-[330px] max-w-[calc(100vw-24px)] bg-white dark:bg-slate-900 rounded-2xl border border-slate-100 dark:border-slate-800/80 z-50 flex flex-col overflow-hidden pointer-events-auto"
                  dir="rtl"
                >
                  {/* Drawer Header - Clean Profile Box matching Garage Sidebar */}
                  <div className="p-3 sm:p-4 border-b border-slate-100 dark:border-slate-800/60 font-sans">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-3">
                        <div className="w-12 h-12 rounded-2xl bg-amber-400 dark:bg-amber-400 flex items-center justify-center text-slate-950 font-extrabold shrink-0">
                          <Shield className="w-6 h-6 stroke-[2.5]" />
                        </div>
                        <div className="flex flex-col text-right">
                          <span className="text-mobile-wrap text-sm font-black text-slate-900 dark:text-slate-100 max-w-[150px] leading-snug">
                            {'مالك النظام'}
                          </span>
                        </div>
                      </div>
                      
                      <button 
                        type="button"
                        onClick={() => setShowMenu(false)}
                        className="w-11 h-11 bg-red-600 text-white rounded-xl flex items-center justify-center outline-none cursor-pointer shrink-0"
                      >
                        <X className="w-6 h-6 stroke-[2.5]" />
                      </button>
                    </div>
                  </div>

                  {/* Drawer Content Area */}
                  <div className="flex-1 overflow-y-auto p-3 sm:p-4 space-y-3 custom-scrollbar-slate font-sans">

                    {/* Appearance Settings Button */}
                    <button 
                      type="button"
                      onClick={() => {
                        setShowMenu(false);
                        onOpenAppearanceSettings();
                      }}
                      className="w-full flex items-center justify-between p-2.5 bg-[#faf9f6] dark:bg-slate-900 text-slate-800 dark:text-slate-200 rounded-xl border-2 border-slate-200 dark:border-slate-800 outline-none cursor-pointer"
                    >
                      <div className="flex items-center gap-2.5">
                        <div className="w-8 h-8 rounded-lg bg-slate-900 dark:bg-amber-400 text-amber-400 dark:text-slate-950 flex items-center justify-center shrink-0 ">
                          <Sliders className="w-4 h-4 text-amber-400 dark:text-slate-950" />
                        </div>
                        <span className="font-bold text-sm text-slate-800 dark:text-slate-200">{'إعدادات المظهر'}</span>
                      </div>
                    </button>

                    {/* System Config Sync (perf plan 2026-11-21): opens the
                        manual cache-sync page FULLSCREEN over the dashboard —
                        same activation pattern as the garage dashboard's
                        reports page (corner menu → drawer → page). The card
                        inside the Settings tab was removed; this drawer entry
                        is the single path to the page now. */}
                    <button 
                      type="button"
                      onClick={() => {
                        setShowMenu(false);
                        onOpenConfigSync();
                      }}
                      className="w-full flex items-center justify-between p-2.5 bg-[#faf9f6] dark:bg-slate-900 text-slate-800 dark:text-slate-200 rounded-xl border-2 border-slate-200 dark:border-slate-800 outline-none cursor-pointer"
                    >
                      <div className="flex items-center gap-2.5">
                        <div className="w-8 h-8 rounded-lg bg-sky-600 text-white flex items-center justify-center shrink-0 ">
                          <RefreshCw className="w-4 h-4" />
                        </div>
                        <span className="font-bold text-sm text-slate-800 dark:text-slate-200">{'مزامنة إعدادات النظام'}</span>
                      </div>
                    </button>
                  </div>

                  {/* Logout Button in Bottom Bar */}
                  <div className="p-3.5 border-t border-slate-100 dark:border-slate-800/60 bg-slate-50/40 dark:bg-slate-900/40">
                    <button 
                      type="button"
                      onClick={() => {
                        setShowMenu(false);
                        onLogout();
                      }}
                      className="w-full flex items-center justify-center gap-2.5 py-2.5 bg-red-600 text-white rounded-xl font-black text-sm outline-none cursor-pointer"
                    >
                      <LogOut className="w-5 h-5 rotate-180" />
                      <span>{'تسجيل الخروج'}</span>
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      </header>

      {/* Fixed Quranic Verse — the admin's home tab only. On settings and
          money tabs it was pure repeated noise on every screen. */}
      {activeTab === 'garages' && (
        <div className="w-full text-center py-2.5 bg-slate-50/50 dark:bg-slate-900/30 border-b border-slate-200 dark:border-slate-800/80 hidden-on-print shrink-0 z-10">
          <p className="text-[11px] sm:text-xs md:text-sm font-semibold text-amber-600 dark:text-amber-400 tracking-wide font-serif leading-tight dir-rtl">
            « إِنَّا فَتَحْنَا لَكَ فَتْحًا مُبِينًا ۝ لِيَغْفِرَ لَكَ اللَّهُ مَا تَقَدَّمَ مِنْ ذَنْبِكَ وَمَا تَأَخَّرَ »
          </p>
        </div>
      )}
    </>
  );
};
