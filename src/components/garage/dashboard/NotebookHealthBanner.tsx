import { memo } from 'react';
import { AlertTriangle } from 'lucide-react';

interface NotebookHealthBannerProps {
  wiped: boolean;
  persistenceDenied: boolean;
}

// Offline, on-phone storage warnings for the garage dashboard. Rose = problem
// (the visual contract: orange live/positive, slate transitional, rose problem).
// Both facts are rare; when neither applies the banner renders nothing.
export const NotebookHealthBanner = memo(({ wiped, persistenceDenied }: NotebookHealthBannerProps) => {
  if (!wiped && !persistenceDenied) return null;
  return (
    <div className="flex flex-col gap-1.5 w-full" role="alert">
      {wiped && (
        <div
          data-testid="notebook-wipe-warning"
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-rose-500/10 text-rose-600 text-[11px] font-black"
        >
          <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span>تنبيه: ذاكرة التطبيق على الهاتف اتمسحت. السجل القديم غير متاح — عند توفر النت هيتم تحديث البيانات من جديد.</span>
        </div>
      )}
      {persistenceDenied && (
        <div
          data-testid="storage-persistence-warning"
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-rose-500/10 text-rose-600 text-[11px] font-black"
        >
          <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span>تحذير: الهاتف ممكن يحذف بيانات التطبيق تلقائيًا لو امتلأت مساحة التخزين.</span>
        </div>
      )}
    </div>
  );
});
