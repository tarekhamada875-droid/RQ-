import React, { useCallback, useEffect, useState } from 'react';
import { Loader2, Package, Plus, Save, Star, Trash2 } from 'lucide-react';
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
  availableToDelegates: true,
});

// The admin's package catalog: the whole billing surface of the app.
// Garages buy TIME here — a package adds days to a garage's expiry. The
// availableToDelegates flag controls the current delegate request catalog;
// it does not control commission. The catalog is saved as a whole (one POST
// carries every package).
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
    if (isSaving || !draft) return;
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
    if (isSaving) return;
    const next = packages.filter((x) => x.id !== id);
    setPackages(next);
    // A1: same rollback — if the server reject the delete (e.g. network
    // error mid-save), reload so the package reappears instead of staying
    // gone in the UI while still existing on the server.
    void persistPackages(next, 'تم حذف الباقة').then((saved) => { if (!saved) void load(); });
  };

  // Owner request: a per-package toggle that marks a package as "golden"
  // (a special gold appearance for the best long-term deal). Persisted with
  // the whole catalog so it survives reloads.
  const handleToggleGolden = (pkg: PackageDefLike) => {
    if (isSaving) return;
    const next = packages.map((p) => (p.id === pkg.id ? { ...p, golden: !p.golden } : p));
    setPackages(next);
    void persistPackages(next, pkg.golden ? 'تم إلغاء الباقة الذهبية' : 'تم تفعيل الباقة الذهبية').then((saved) => { if (!saved) void load(); });
  };

  return (
    <div className="p-4 space-y-4" dir="rtl">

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
            <label className="flex items-center gap-2 mt-6">
              <input
                type="checkbox"
                checked={draft.availableToDelegates}
                onChange={(e) => setDraft({ ...draft, availableToDelegates: e.target.checked })}
                className="w-5 h-5 accent-slate-900 dark:accent-white"
              />
              <span className="text-xs font-black text-slate-600 dark:text-slate-300">متاحة للمندوبين</span>
            </label>
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={handleSaveDraft}
              disabled={isSaving}
              className="flex-1 min-h-11 rounded-xl bg-slate-900 dark:bg-white text-white dark:text-slate-900 text-sm font-black flex items-center justify-center gap-2 disabled:opacity-50"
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
          [...packages].sort((a, b) => a.priceEgp - b.priceEgp).map((p) => (
            <div
              key={p.id}
              className={`rounded-2xl p-4 flex items-center gap-3 border ${p.golden ? 'border-yellow-400 bg-gradient-to-br from-yellow-50 via-yellow-100 to-yellow-200 dark:from-yellow-950/40 dark:to-yellow-900/30 dark:border-yellow-700' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800'}`}
            >
              <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${p.golden ? 'bg-yellow-400 text-yellow-950' : 'bg-slate-900 dark:bg-white text-white dark:text-slate-900'}`}>
                <Package className="w-5 h-5" />
              </div>
              <div className="flex-1 min-w-0">
                <p className="font-black text-sm text-slate-900 dark:text-white truncate">{p.name}</p>
                <p className="text-xs font-bold text-slate-400">
                  {`${formatNumberEn(p.days)} يوم — ${formatNumberEn(p.priceEgp)} ج.م`}
                  {!p.availableToDelegates ? ' — غير متاحة للمندوبين' : ''}
                </p>
              </div>
              <button
                type="button"
                onClick={() => handleToggleGolden(p)}
                disabled={isSaving}
                aria-label={p.golden ? 'إلغاء الباقة الذهبية' : 'تفعيل الباقة الذهبية'}
                aria-pressed={!!p.golden}
                className={`w-9 h-9 rounded-lg flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-50 ${p.golden ? 'bg-yellow-400 text-yellow-950' : 'bg-slate-100 dark:bg-slate-800 text-slate-400 dark:text-slate-500'}`}
              >
                <Star className="w-4 h-4" fill={p.golden ? 'currentColor' : 'none'} />
              </button>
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
      </div>
    </div>
  );
};
