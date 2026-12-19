import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { ChevronRight, Download, Share2, Upload } from 'lucide-react';
import { useBodyScrollLock } from '../../../hooks/useBodyScrollLock';
import { formatNumberAr } from '../../../utils/money';
import {
  backupFileName,
  buildBackup,
  parseBackup,
  restoreBackup,
  type BackupParseError,
  type GarageBackupFile,
} from '../../../offline/backup';
import { getNotebook } from '../../../offline/notebookInstance';
import type { Garage } from '../../../types';

interface GarageBackupViewProps {
  garage: Garage;
  onClose: () => void;
  pendingFile?: File | null;
  onPendingFileConsumed?: () => void;
}

const LAST_BACKUP_KEY = 'rq-last-backup-at';
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

const ERROR_MESSAGES: Record<BackupParseError, string> = {
  'not-backup': 'هذا ليس ملف نسخة احتياطية من RQ',
  'wrong-garage': 'هذا الملف يخص جراج آخر — لا يمكن استعادته هنا',
  'unsupported-version': 'تم إنشاء هذه النسخة بإصدار أحدث من التطبيق — حدّث التطبيق أولاً',
};

function downloadJson(fileName: string, json: string): void {
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function formatBackupDate(timestamp: number): string {
  return new Date(timestamp).toLocaleDateString('ar-EG', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
}

function formatLastBackup(timestamp: number | null): string {
  if (timestamp == null) return 'لم تقم بتحميل نسخة احتياطية بعد';
  const diff = Date.now() - timestamp;
  if (diff < 60 * 1000) return 'آخر نسخة احتياطية: الآن';
  const days = Math.floor(diff / (24 * 60 * 60 * 1000));
  if (days < 1) {
    const hours = Math.floor(diff / (60 * 60 * 1000));
    return `آخر نسخة احتياطية: منذ ${formatNumberAr(hours)} ساعة`;
  }
  return `آخر نسخة احتياطية: منذ ${formatNumberAr(days)} يوم`;
}

type RestoreState =
  | { phase: 'idle' }
  | { phase: 'reading' }
  | { phase: 'error'; error: BackupParseError }
  | { phase: 'preview'; backup: GarageBackupFile; fileName: string; raw: string }
  | { phase: 'restoring' }
  | { phase: 'done' };

export const GarageBackupView = memo(
  ({ garage, onClose, pendingFile, onPendingFileConsumed }: GarageBackupViewProps) => {
    const [lastBackupAt, setLastBackupAt] = useState<number | null>(null);
    const [restoreState, setRestoreState] = useState<RestoreState>({ phase: 'idle' });
    const [isExporting, setIsExporting] = useState(false);
    const [exportError, setExportError] = useState(false);
    const [fellBackToDownload, setFellBackToDownload] = useState(false);
    const fileInputRef = useRef<HTMLInputElement | null>(null);

    useBodyScrollLock();

    useEffect(() => {
      const stored = window.localStorage.getItem(LAST_BACKUP_KEY);
      const parsed = stored == null ? null : Number(stored);
      setLastBackupAt(parsed != null && Number.isFinite(parsed) ? parsed : null);
    }, []);

    const handleParsedText = useCallback(
      (raw: string, fileName: string) => {
        const result = parseBackup(raw, garage.id);
        if (!result.ok) {
          setRestoreState({ phase: 'error', error: result.error });
          return;
        }
        setRestoreState({ phase: 'preview', backup: result.backup, fileName, raw });
      },
      [garage.id],
    );

    const handleFile = useCallback(
      (file: File) => {
        setRestoreState({ phase: 'reading' });
        file
          .text()
          .then((raw) => handleParsedText(raw, file.name))
          .catch(() => setRestoreState({ phase: 'error', error: 'not-backup' }));
      },
      [handleParsedText],
    );

    useEffect(() => {
      if (pendingFile) {
        handleFile(pendingFile);
        onPendingFileConsumed?.();
      }
    }, [pendingFile, handleFile, onPendingFileConsumed]);

    const exportBackup = useCallback(
      async (preferShare: boolean): Promise<void> => {
        setIsExporting(true);
        setExportError(false);
        setFellBackToDownload(false);
        try {
          const notebook = await getNotebook();
          const backup = await buildBackup(notebook, garage.id);
          const json = JSON.stringify(backup);
          const fileName = backupFileName(garage.name, backup.createdAt);
          const file = new File([json], fileName, { type: 'application/json' });
          let shared = false;
          if (preferShare) {
            const canShare =
              typeof navigator !== 'undefined' &&
              typeof navigator.canShare === 'function' &&
              navigator.canShare({ files: [file] }) &&
              typeof navigator.share === 'function';
            if (canShare) {
              try {
                await navigator.share({ files: [file], title: fileName });
                shared = true;
              } catch (error) {
                if ((error as { name?: string } | null)?.name === 'AbortError') {
                  setIsExporting(false);
                  return;
                }
              }
            }
          }
          if (!shared) {
            if (preferShare) setFellBackToDownload(true);
            downloadJson(fileName, json);
          }
          const now = Date.now();
          window.localStorage.setItem(LAST_BACKUP_KEY, String(now));
          setLastBackupAt(now);
        } catch {
          setExportError(true);
        } finally {
          setIsExporting(false);
        }
      },
      [garage.id, garage.name],
    );

    const handleExport = useCallback(() => exportBackup(true), [exportBackup]);

    const handleDownload = useCallback(() => exportBackup(false), [exportBackup]);

    const confirmRestore = useCallback(async () => {
      if (restoreState.phase !== 'preview') return;
      setRestoreState({ phase: 'restoring' });
      try {
        const notebook = await getNotebook();
        await restoreBackup(notebook, restoreState.backup);
        setRestoreState({ phase: 'done' });
      } catch {
        setRestoreState({ phase: 'error', error: 'not-backup' });
      }
    }, [restoreState]);

    const lastBackupStale = lastBackupAt == null || Date.now() - lastBackupAt > SEVEN_DAYS_MS;
    const isBusy = restoreState.phase === 'reading' || restoreState.phase === 'restoring' || isExporting;

    return (
      <div
        className="fixed inset-0 bg-[#faf9f6] dark:bg-slate-950 z-[100] flex flex-col pt-safe px-safe overflow-hidden screen-slide"
        dir="rtl"
      >
        <div className="flex items-center gap-3 px-4 py-3 border-b border-slate-200 dark:border-slate-800 shrink-0">
          <button
            type="button"
            onClick={onClose}
            aria-label="رجوع"
            className="w-9 h-9 rounded-xl bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-300 flex items-center justify-center outline-none"
          >
            <ChevronRight className="w-5 h-5" />
          </button>
          <h2 className="text-lg font-black text-slate-900 dark:text-slate-100">النسخة الاحتياطية</h2>
        </div>

        <div className="flex-1 overflow-y-auto px-4 py-4 space-y-4 custom-scrollbar-slate">
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 text-sm font-bold text-slate-600 dark:text-slate-300 leading-relaxed">
            <p>
              {
                'الاشتراكات محفوظة على السيرفر ولا تضيع أبداً — أما سجلات السيارات فتعيش على هذا الهاتف فقط. لذا حمّل نسخة احتياطية قبل تغيير الهاتف أو تصفيره.'
              }
            </p>
          </div>

          <p
            className={`text-sm font-bold ${lastBackupStale ? 'text-yellow-600 dark:text-yellow-400' : 'text-slate-500 dark:text-slate-400'}`}
          >
            {formatLastBackup(lastBackupAt)}
          </p>

          {restoreState.phase === 'error' && (
            <div
              role="alert"
              className="rounded-xl border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/40 p-4 text-sm font-black text-red-600 dark:text-red-400"
            >
              {ERROR_MESSAGES[restoreState.error]}
            </div>
          )}

          {fellBackToDownload && (
            <div
              role="status"
              className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 text-sm font-bold text-slate-600 dark:text-slate-300"
            >
              {'تعذّرت المشاركة — تم حفظ النسخة في ملفات الهاتف بدلاً منها'}
            </div>
          )}

          {exportError && (
            <div
              role="alert"
              className="rounded-xl border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/40 p-4 text-sm font-black text-red-600 dark:text-red-400"
            >
              {'تعذر إنشاء النسخة — حاول مرة أخرى'}
            </div>
          )}

          {restoreState.phase === 'done' && (
            <div
              role="status"
              className="rounded-xl border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 p-4 text-sm font-black text-emerald-600 dark:text-emerald-400"
            >
              {'تم استعادة البيانات بنجاح'}
            </div>
          )}

          {restoreState.phase === 'preview' && (
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-3">
              <p className="text-sm font-bold text-slate-600 dark:text-slate-300">
                {'ملف النسخة:'}
                <span className="block text-xs font-mono text-slate-500 dark:text-slate-400 break-all">
                  {restoreState.fileName}
                </span>
              </p>
              <p className="text-sm font-bold text-slate-600 dark:text-slate-300">
                {`حُفظ في ${formatBackupDate(restoreState.backup.createdAt)} — به ${formatNumberAr(restoreState.backup.cars.length)} سيارة و ${formatNumberAr(restoreState.backup.subscribers.length)} مشترك.`}
              </p>
              <p className="text-sm font-black text-slate-900 dark:text-slate-100">
                {'هل تريد استبدال بيانات هذا الهاتف بالكامل بهذه النسخة؟'}
              </p>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={confirmRestore}
                  className="flex-1 py-2.5 rounded-xl bg-slate-900 dark:bg-white text-white dark:text-slate-900 font-black text-sm outline-none"
                >
                  {'استبدال البيانات'}
                </button>
                <button
                  type="button"
                  onClick={() => setRestoreState({ phase: 'idle' })}
                  className="flex-1 py-2.5 rounded-xl border-2 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 font-black text-sm outline-none"
                >
                  {'إلغاء'}
                </button>
              </div>
            </div>
          )}

          {restoreState.phase !== 'preview' && restoreState.phase !== 'done' && (
            <div className="space-y-2">
              <button
                type="button"
                onClick={handleDownload}
                disabled={isBusy}
                className="w-full flex items-center justify-between p-3 bg-[#faf9f6] dark:bg-slate-900 text-slate-800 dark:text-slate-200 rounded-xl border-2 border-slate-200 dark:border-slate-800 outline-none disabled:opacity-60"
              >
                <span className="flex items-center gap-2.5">
                  <Download className="w-4 h-4" aria-hidden="true" />
                  <span className="font-bold text-sm">{'تنزيل نسخة احتياطية'}</span>
                </span>
              </button>
              <button
                type="button"
                onClick={handleExport}
                disabled={isBusy}
                className="w-full flex items-center justify-between p-3 bg-[#faf9f6] dark:bg-slate-900 text-slate-800 dark:text-slate-200 rounded-xl border-2 border-slate-200 dark:border-slate-800 outline-none disabled:opacity-60"
              >
                <span className="flex items-center gap-2.5">
                  <Share2 className="w-4 h-4" aria-hidden="true" />
                  <span className="font-bold text-sm">{'مشاركة النسخة'}</span>
                </span>
              </button>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={isBusy}
                className="w-full flex items-center justify-between p-3 bg-[#faf9f6] dark:bg-slate-900 text-slate-800 dark:text-slate-200 rounded-xl border-2 border-slate-200 dark:border-slate-800 outline-none disabled:opacity-60"
              >
                <span className="flex items-center gap-2.5">
                  <Upload className="w-4 h-4" aria-hidden="true" />
                  <span className="font-bold text-sm">{'استعادة نسخة احتياطية'}</span>
                </span>
              </button>
              <p className="px-1 text-[11px] font-bold text-slate-400 dark:text-slate-500">
                {'اختر الملف الذي يبدأ اسمه بـ RQ-Backup'}
              </p>
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                className="hidden"
                aria-label="اختيار ملف النسخة الاحتياطية"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = '';
                  if (file) handleFile(file);
                }}
              />
            </div>
          )}

          {isBusy && (
            <p role="status" className="text-sm font-bold text-slate-500 dark:text-slate-400">
              {'لحظة من فضلك…'}
            </p>
          )}
        </div>
      </div>
    );
  },
);
