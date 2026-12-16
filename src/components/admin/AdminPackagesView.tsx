import React, { useCallback, useEffect, useState } from 'react';
import { ChevronRight, Loader2, Package, Plus, RefreshCw, Save, Trash2 } from 'lucide-react';
import { adminBillingService, type PackageDefLike } from '../../services/adminBillingService';
import { useBackHandler } from '../../hooks/backHandler';
import { formatNumberEn } from '../../utils/money';

// Client mirror of server/domain/packages.ts validation rules (parsePackageCatalog).
// The server rejects mismatched values with INVALID_PACKAGE_* codes; matching
// here means the admin sees the problem before the round trip, and the
// optimistic update is never left desynced from the server catalog.
const PACKAGE_NAME_MAX_LENGTH = 60;
const PACKAGE_DAYS_MIN = 1;
const PACKAGE_DAYS_MAX = 3650;
const PACKAGE_PRICE_MAX_EGP = 1_000_000;

interface DraftValidation {
  ok: boolean;
  error?: string;
}
function validateDraft(d: PackageDefLike): DraftValidation {
  const name = d.name.trim();
  if (!name) return { ok: false, error: 'اكتب اسم الباقة' };
  if (name.length > PACKAGE_NAME_MAX_LENGTH) return { ok: false, error: `اسم الباقة طويل — حد ${PACKAGE_NAME_MAX_LENGTH} حرف` };
  if (!Number.isInteger(d.days) || d.days < PACKAGE_DAYS_MIN || d.days > PACKAGE_DAYS_MAX)
    return { ok: false, error: `عدد الأيام لازم يكون عدد صحيح بين ${PACKAGE_DAYS_MIN} و ${PACKAGE_DAYS_MAX}` };
  if (!Number.isFinite(d.priceEgp) || d.priceEgp < 0 || d.priceEgp > PACKAGE_PRICE_MAX_EGP)
    return { ok: false, error: `السعر لازم يكون بين 0 و ${PACKAGE_PRICE_MAX_EGP} ج.م` };
  if (!Number.isFinite(d.delegateCommissionEgp) || d.delegateCommissionEgp < 0 || d.delegateCommissionEgp > d.priceEgp)
    return { ok: false, error: 'عمولة المندوب لازم تكون بين 0 والسعر' };
  return { ok: true };
}

interface AdminPackagesViewProps {
  onBack: () => void;
  showToast?: (message: string, type?: 'success' | 'error' | 'info') => void;
}

const emptyDraft = (): PackageDefLike => ({
  id: '',
  name: '',
  days: 30,
  priceEgp: 450,
  delegateCommissionEgp: 0,
  availableToDelegates: true,
});

// The admin's package catalog: the whole billing surface of the app.
// Garages buy TIME here — a package adds days to a garage's expiry, and
// delegates sell exactly the packages marked availableToDelegates. The
// catalog is saved as a whole (one POST carries every package).
export const AdminPackagesView: React.FC<AdminPackagesViewProps> = ({ onBack, showToast }) => {
  const [packages, setPackages] = useState<PackageDefLike[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [draft, setDraft] = useState<PackageDefLike | null>(null);

  useBackHandler(() => { if (draft) { setDraft(null); return true; } onBack(); return true; }, true);

  const load = useCallback(async () => {
    setIsLoading(true);
    try {
      const list = await adminBillingService.getPackages();
      setPackages(list);
    } catch {
      showToast?.('تعذر تحميل الباقات', 'error');
    } finally {
      setIsLoading(false);
    }
  }, [showToast]);

  useEffect(() => { void load(); }, [load]);

  // Every change (create, edit, delete) persists to the server IMMEDIATELY.
  // The catalog used to be local-only until a separate "save all" tap —
  // leaving the page silently threw the change away.
  const persistPackages = useCallback(async (next: PackageDefLike[], successMessage: string) => {
    if (isSaving) return false;
    setIsSaving(true);
    try {
      await adminBillingService.adminSavePackages(next);
      showToast?.(successMessage, 'success');
      return true;
    } catch {
      showToast?.('تعذر حفظ الباقات على السيرفر — حاول مرة أخرى', 'error');
      return false;
    } finally {
      setIsSaving(false);
    }
  }, [isSaving, showToast]);

  const handleSaveDraft = () => {
    if (!draft) return;
    const v = validateDraft(draft);
    if (!v.ok) { showToast?.(v.error!, 'error'); return; }
    const id = draft.id.trim() || `pkg_${Date.now()}`;
    const exists = packages.some((p) => p.id === id);
    const entry: PackageDefLike = { ...draft, id, name: draft.name.trim() };
    const next = exists ? packages.map((p) => (p.id === id ? entry : p)) : [...packages, entry];
    setPackages(next);
    setDraft(null);
    // A1: reload from server on failure so the UI never shows a package the
    // server rejected (e.g. the server's parsePackageCatalog caught something
    // our mirror missed). Without this the list would desync silently.
    void persistPackages(next, exists ? 'تم تحديث الباقة' : 'تم إضافة الباقة').then((saved) => { if (!saved) void load(); });
  };

  const handleDelete = (id: string) => {
    const next = packages.filter((x) => x.id !== id);
    setPackages(next);
    // A1: same rollback — if the server reject the delete (e.g. network
    // error mid-save), reload so the package reappears instead of staying
    // gone in the UI while still existing on the server.
    void persistPackages(next, 'تم حذف الباقة').then((saved) => { if (!saved) void load(); });
  };

  const handleSaveAll = async () => {
    const saved = await persistPackages(packages, 'تم حفظ الباقات');
    if (!saved) void load();
  };

  return (
    <div className="p-4 space-y-4" dir="rtl">
      <div className="flex items-center justify-between">
        <button
          type="button"
          onClick={onBack}
          className="flex items-center gap-1 text-sm font-black text-slate-600 dark:text-slate-300"
        >
          <ChevronRight className="w-4 h-4" />
          {'رجوع'}
        </button>
        <h2 className="font-black text-base text-slate-900 dark:text-white">{'باقات الجراجات'}</h2>
        <button
          type="button"
          onClick={() => void load()}
          className="w-9 h-9 rounded-xl bg-slate-900 dark:bg-slate-800 text-white flex items-center justify-center"
          aria-label="تحديث"
        >
          {isLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
        </button>
      </div>

      {draft && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <label className="col-span-2 space-y-1 block">
              <span className="text-xs font-black text-slate-500 dark:text-slate-400">اسم الباقة</span>
              <input
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                className="w-full min-h-11 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-transparent text-sm font-bold"
                placeholder="مثال: شهر كامل"
              />
            </label>
            <label className="space-y-1 block">
              <span className="text-xs font-black text-slate-500 dark:text-slate-400">عدد الأيام</span>
              <input
                type="number"
                inputMode="numeric"
                value={String(draft.days)}
                onChange={(e) => setDraft({ ...draft, days: Number(e.target.value) || 0 })}
                className="w-full min-h-11 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-transparent text-sm font-bold"
              />
            </label>
            <label className="space-y-1 block">
              <span className="text-xs font-black text-slate-500 dark:text-slate-400">سعر الباقة (ج.م)</span>
              <input
                type="number"
                inputMode="decimal"
                value={String(draft.priceEgp)}
                onChange={(e) => setDraft({ ...draft, priceEgp: Number(e.target.value) || 0 })}
                className="w-full min-h-11 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-transparent text-sm font-bold"
              />
            </label>
            <label className="space-y-1 block">
              <span className="text-xs font-black text-slate-500 dark:text-slate-400">عمولة المندوب (ج.م)</span>
              <input
                type="number"
                inputMode="decimal"
                value={String(draft.delegateCommissionEgp)}
                onChange={(e) => setDraft({ ...draft, delegateCommissionEgp: Number(e.target.value) || 0 })}
                className="w-full min-h-11 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-transparent text-sm font-bold"
              />
            </label>
            <label className="flex items-center gap-2 mt-6">
              <input
                type="checkbox"
                checked={draft.availableToDelegates}
                onChange={(e) => setDraft({ ...draft, availableToDelegates: e.target.checked })}
                className="w-5 h-5 accent-slate-900 dark:accent-amber-400"
              />
              <span className="text-xs font-black text-slate-600 dark:text-slate-300">متاحة للمندوبين</span>
            </label>
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={handleSaveDraft}
              className="flex-1 min-h-11 rounded-xl bg-slate-900 dark:bg-amber-400 dark:text-slate-950 text-white text-sm font-black flex items-center justify-center gap-2"
            >
              <Save className="w-4 h-4" />
              {'حفظ الباقة'}
            </button>
            <button
              type="button"
              onClick={() => setDraft(null)}
              className="min-h-11 px-4 rounded-xl border border-slate-200 dark:border-slate-700 text-sm font-black text-slate-600 dark:text-slate-300"
            >
              {'إلغاء'}
            </button>
          </div>
        </div>
      )}

      <div className="space-y-2">
        {isLoading && packages.length === 0 ? (
          <div className="py-10 flex justify-center">
            <Loader2 className="w-6 h-6 animate-spin text-slate-400" />
          </div>
        ) : packages.length === 0 ? (
          <p className="text-center text-sm font-bold text-slate-400 py-10">لا توجد باقات — أضف أول باقة</p>
        ) : (
          packages.map((p) => (
            <div
              key={p.id}
              className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 flex items-center gap-3"
            >
              <div className="w-10 h-10 rounded-xl bg-slate-900 dark:bg-amber-400 text-amber-400 dark:text-slate-950 flex items-center justify-center shrink-0">
                <Package className="w-5 h-5" />
              </div>
              <div className="flex-1 min-w-0">
                <p className="font-black text-sm text-slate-900 dark:text-white truncate">{p.name}</p>
                <p className="text-xs font-bold text-slate-400">
                  {`${formatNumberEn(p.days)} يوم — ${formatNumberEn(p.priceEgp)} ج.م`}
                  {p.availableToDelegates ? ` — عمولة المندوب ${formatNumberEn(p.delegateCommissionEgp)} ج.م` : ' — غير متاحة للمندوبين'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDraft(p)}
                className="text-xs font-black text-sky-600 dark:text-sky-400 px-2"
              >
                {'تعديل'}
              </button>
              <button
                type="button"
                onClick={() => handleDelete(p.id)}
                className="w-9 h-9 rounded-lg bg-rose-500/10 text-rose-600 dark:text-rose-400 flex items-center justify-center"
                aria-label="حذف الباقة"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            </div>
          ))
        )}
      </div>

      <div className="flex gap-2 pb-6">
        {!draft && (
          <button
            type="button"
            onClick={() => setDraft(emptyDraft())}
            className="flex-1 min-h-11 rounded-xl border-2 border-dashed border-slate-300 dark:border-slate-700 text-sm font-black text-slate-500 dark:text-slate-400 flex items-center justify-center gap-2"
          >
            <Plus className="w-4 h-4" />
            {'باقة جديدة'}
          </button>
        )}
        <button
          type="button"
          disabled={isSaving || isLoading}
          onClick={() => void handleSaveAll()}
          className="flex-1 min-h-11 rounded-xl bg-slate-900 dark:bg-amber-400 dark:text-slate-950 text-white text-sm font-black flex items-center justify-center gap-2 disabled:opacity-50"
        >
          {isSaving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
          {'حفظ كل الباقات'}
        </button>
      </div>
    </div>
  );
};
