import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { useBodyScrollLock } from '../../../hooks/useBodyScrollLock';
import { formatNumberAr } from '../../../utils/money';
import {
  backupFileName,
  backupFingerprint,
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
const LAST_BACKUP_HASH_KEY = 'rq-last-backup-hash';
const LAST_RESTORED_HASH_KEY = 'rq-last-restored-hash';
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const WHATSAPP_SHARE_NAME = 'RQ-backup.json';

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

interface SharePayload {
  file: File;
  backup: GarageBackupFile;
}

function prepareSharePayload(garageId: string): Promise<SharePayload> {
  return getNotebook().then(async (notebook) => {
    const backup = await buildBackup(notebook, garageId);
    const file = new File([JSON.stringify(backup)], WHATSAPP_SHARE_NAME, { type: 'application/json' });
    return { file, backup };
  });
}

function formatBackupDate(timestamp: number): string {
  return new Date(timestamp).toLocaleDateString('ar-EG', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
}

function formatStaleDays(timestamp: number): string {
  const days = Math.max(1, Math.floor((Date.now() - timestamp) / (24 * 60 * 60 * 1000)));
  return `متسجلش من ${formatNumberAr(days)} يوم`;
}

type RestoreState =
  | { phase: 'idle' }
  | { phase: 'reading' }
  | { phase: 'error'; error: BackupParseError }
  | { phase: 'preview'; backup: GarageBackupFile; fileName: string; isRepeat: boolean }
  | { phase: 'restoring' }
  | { phase: 'done'; cars: number; subscribers: number };

type SavedState = { phase: 'fresh'; via: 'phone' | 'whatsapp' } | { phase: 'idle' };

export const GarageBackupView = memo(
  ({ garage, onClose, pendingFile, onPendingFileConsumed }: GarageBackupViewProps) => {
    const [lastBackupAt, setLastBackupAt] = useState<number | null>(null);
    const [counts, setCounts] = useState<{ cars: number; subscribers: number } | null>(null);
    const [currentFingerprint, setCurrentFingerprint] = useState<string | null>(null);
    const [storedFingerprint, setStoredFingerprint] = useState<string | null>(null);
    const [whatsappFailed, setWhatsappFailed] = useState(false);
    const [shareDiagnostic, setShareDiagnostic] = useState<string | null>(null);
    const [savedState, setSavedState] = useState<SavedState>({ phase: 'idle' });
    const [restoreState, setRestoreState] = useState<RestoreState>({ phase: 'idle' });
    const [isSaving, setIsSaving] = useState(false);
    const [isSharing, setIsSharing] = useState(false);
    const [exportError, setExportError] = useState(false);
    const fileInputRef = useRef<HTMLInputElement | null>(null);
  const sharePayloadRef = useRef<SharePayload | null>(null);

    useBodyScrollLock();

    useEffect(() => {
      const stored = window.localStorage.getItem(LAST_BACKUP_KEY);
      const parsed = stored == null ? null : Number(stored);
      setLastBackupAt(parsed != null && Number.isFinite(parsed) ? parsed : null);
      const storedHash = window.localStorage.getItem(LAST_BACKUP_HASH_KEY);
      setStoredFingerprint(storedHash == null || storedHash === '' ? null : storedHash);
      let alive = true;
      prepareSharePayload(garage.id)
        .then((payload) => {
          sharePayloadRef.current = payload;
          if (alive) {
            setCounts({ cars: payload.backup.cars.length, subscribers: payload.backup.subscribers.length });
            setCurrentFingerprint(backupFingerprint(payload.backup));
          }
        })
        .catch(() => {});
      return () => {
        alive = false;
      };
    }, [garage.id]);

    const handleParsedText = useCallback(
      (raw: string, fileName: string) => {
        const result = parseBackup(raw, garage.id);
        if (!result.ok) {
          setRestoreState({ phase: 'error', error: result.error });
          return;
        }
        const lastRestoredHash = window.localStorage.getItem(LAST_RESTORED_HASH_KEY);
        const isRepeat = lastRestoredHash != null && lastRestoredHash === backupFingerprint(result.backup);
        setRestoreState({ phase: 'preview', backup: result.backup, fileName, isRepeat });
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

    const stampBackup = useCallback((backup: GarageBackupFile, via: 'phone' | 'whatsapp') => {
      const now = Date.now();
      window.localStorage.setItem(LAST_BACKUP_KEY, String(now));
      window.localStorage.setItem(LAST_BACKUP_HASH_KEY, backupFingerprint(backup));
      setStoredFingerprint(backupFingerprint(backup));
      setLastBackupAt(now);
      setSavedState({ phase: 'fresh', via });
      setCounts({ cars: backup.cars.length, subscribers: backup.subscribers.length });
    }, []);

    const saveToPhone = useCallback(async (): Promise<void> => {
      setIsSaving(true);
      setExportError(false);
      try {
        const notebook = await getNotebook();
        const backup = await buildBackup(notebook, garage.id);
        const json = JSON.stringify(backup);
        const fileName = backupFileName(garage.name, backup.createdAt);
        downloadJson(fileName, json);
        stampBackup(backup, 'phone');
      } catch {
        setExportError(true);
      } finally {
        setIsSaving(false);
      }
    }, [garage.id, garage.name, stampBackup]);

    const attemptShare = useCallback(
      (payload: SharePayload): void => {
        const { file, backup } = payload;
        const json = JSON.stringify(backup);
        const fileName = backupFileName(garage.name, backup.createdAt);
        setIsSharing(true);
        const onDone = () => {
          stampBackup(backup, 'whatsapp');
          setIsSharing(false);
        };
        const onFail = (error: unknown) => {
          const err = error as { name?: string; message?: string } | null;
          if (err?.name === 'AbortError') {
            setIsSharing(false);
            return;
          }
          setShareDiagnostic(`${err?.name ?? 'Error'}: ${err?.message ?? String(error)}`);
          downloadJson(fileName, json);
          stampBackup(backup, 'phone');
          setWhatsappFailed(true);
          setIsSharing(false);
        };
        if (typeof navigator.share !== 'function') {
          onFail(new Error('share-unavailable'));
          return;
        }
        let attempt: Promise<void>;
        try {
          attempt = navigator.share({ files: [file], title: WHATSAPP_SHARE_NAME });
        } catch (error) {
          onFail(error);
          return;
        }
        attempt.then(onDone, (error: unknown) => {
          if ((error as { name?: string } | null)?.name === 'AbortError') {
            setIsSharing(false);
            return;
          }
          let retry: Promise<void>;
          try {
            retry = navigator.share({
              files: [new File([json], WHATSAPP_SHARE_NAME, { type: 'text/plain' })],
              title: WHATSAPP_SHARE_NAME,
            });
          } catch (error2) {
            onFail(error2);
            return;
          }
          retry.then(onDone, onFail);
        });
      },
      [garage.name, stampBackup],
    );

    const sendToWhatsapp = useCallback((): void => {
      setWhatsappFailed(false);
      setShareDiagnostic(null);
      const payload = sharePayloadRef.current;
      if (payload) {
        attemptShare(payload);
        return;
      }
      setIsSharing(true);
      void prepareSharePayload(garage.id)
        .then((fresh) => {
          sharePayloadRef.current = fresh;
          setIsSharing(false);
          attemptShare(fresh);
        })
        .catch((error: unknown) => {
          const err = error as { name?: string; message?: string } | null;
          setShareDiagnostic(`${err?.name ?? 'Error'}: ${err?.message ?? String(error)}`);
          setExportError(true);
          setIsSharing(false);
        });
    }, [garage.id, attemptShare]);

    const confirmRestore = useCallback(async () => {
      if (restoreState.phase !== 'preview') return;
      setRestoreState({ phase: 'restoring' });
      try {
        const notebook = await getNotebook();
        await restoreBackup(notebook, restoreState.backup);
        window.localStorage.setItem(LAST_RESTORED_HASH_KEY, backupFingerprint(restoreState.backup));
        setRestoreState({
          phase: 'done',
          cars: restoreState.backup.cars.length,
          subscribers: restoreState.backup.subscribers.length,
        });
      } catch {
        setRestoreState({ phase: 'error', error: 'not-backup' });
      }
    }, [restoreState]);

    const hashMatch =
      currentFingerprint != null && storedFingerprint != null && currentFingerprint === storedFingerprint;
    const saved = savedState.phase === 'fresh' || hashMatch;
    const isBusy = restoreState.phase === 'reading' || restoreState.phase === 'restoring' || isSaving || isSharing;

    const ringGlyph = saved ? '✓' : '↓';
    const headline =
      restoreState.phase === 'reading' || restoreState.phase === 'restoring' || isSaving
        ? 'لحظة من فضلك…'
        : savedState.phase === 'fresh'
          ? 'اتحفظت'
          : hashMatch
            ? 'محفوظ'
            : 'دوس هنا تحفظ سياراتك';
    const asleepLine = savedState.phase === 'fresh'
      ? savedState.via === 'whatsapp'
        ? 'النسخة في واتساب'
        : 'النسخة في ملفات الهاتف'
      : 'بياناتك زي النسخة الأخيرة — مفيش جديد';
    const urgentLine =
      lastBackupAt == null
        ? 'عمر ما حفظت'
        : Date.now() - lastBackupAt > SEVEN_DAYS_MS
          ? formatStaleDays(lastBackupAt)
          : null;
    const awakeLine = urgentLine ?? (counts
      ? `${formatNumberAr(counts.cars)} سيارة · ${formatNumberAr(counts.subscribers)} مشتركين`
      : 'سياراتك ومشتركينك كلهم');
    const whatsappLine = isSharing
      ? 'بنحاول نفتح واتساب…'
      : whatsappFailed
        ? 'ما قدرناش نفتح واتساب — نزلت النسخة على هاتفك، افتح واتساب وابعت الملف من هناك'
        : null;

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
          <h2 className="text-lg font-black text-slate-900 dark:text-slate-100">حفظ سياراتك</h2>
        </div>

        {restoreState.phase === 'preview' ? (
          <div className="flex-1 overflow-y-auto px-4 py-6 flex flex-col gap-4 custom-scrollbar-slate" role="region" aria-label="تأكيد الاستعادة">
            <p className="text-center text-xl font-black text-slate-900 dark:text-slate-100">
              {'النسخة دي فيها:'}
            </p>
            <div className="flex flex-col gap-2.5">
              <div className="flex items-center justify-between rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-5 py-4">
                <span className="text-4xl font-black text-slate-900 dark:text-slate-100 tabular-nums">
                  {formatNumberAr(restoreState.backup.cars.length)}
                </span>
                <span className="text-base font-extrabold text-slate-500 dark:text-slate-400">سيارة</span>
              </div>
              <div className="flex items-center justify-between rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-5 py-4">
                <span className="text-4xl font-black text-slate-900 dark:text-slate-100 tabular-nums">
                  {formatNumberAr(restoreState.backup.subscribers.length)}
                </span>
                <span className="text-base font-extrabold text-slate-500 dark:text-slate-400">مشتركين</span>
              </div>
              <div className="flex items-center justify-between rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-5 py-4">
                <span className="text-xl font-black text-slate-900 dark:text-slate-100">
                  {formatBackupDate(restoreState.backup.createdAt)}
                </span>
                <span className="text-base font-extrabold text-slate-500 dark:text-slate-400">تاريخها</span>
              </div>
            </div>
            {restoreState.isRepeat && (
              <div
                role="status"
                className="rounded-xl border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/40 p-4 text-sm font-black text-amber-600 dark:text-amber-400 text-center"
              >
                {'دي نفس آخر نسخة استعادتها — تأكد قبل ما تستبدل تاني'}
              </div>
            )}
            <div className="mt-auto flex flex-col gap-2.5">
              <button
                type="button"
                onClick={confirmRestore}
                disabled={isBusy}
                className="w-full py-5 rounded-2xl bg-slate-900 dark:bg-white text-white dark:text-slate-900 font-black text-lg outline-none disabled:opacity-60"
              >
                {restoreState.isRepeat ? 'استبدل تاني' : 'استبدل بيانات الهاتف ده'}
              </button>
              <button
                type="button"
                onClick={() => setRestoreState({ phase: 'idle' })}
                disabled={isBusy}
                className="w-full py-3 rounded-2xl text-slate-400 dark:text-slate-500 font-extrabold text-sm outline-none"
              >
                {'سيبيها زي ما هي'}
              </button>
            </div>
          </div>
        ) : restoreState.phase === 'done' ? (
          <div className="flex-1 overflow-y-auto px-4 py-6 flex flex-col items-center justify-center gap-5 custom-scrollbar-slate" role="region" aria-label="تمت الاستعادة">
            <div className="text-7xl font-black text-emerald-500 dark:text-emerald-400 leading-none">✓</div>
            <p className="text-2xl font-black text-slate-900 dark:text-slate-100">{'كل حاجة رجعت زي ما كانت'}</p>
            <p className="text-sm font-bold text-slate-500 dark:text-slate-400">
              {`${formatNumberAr(restoreState.cars)} سيارة · ${formatNumberAr(restoreState.subscribers)} مشتركين`}
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="w-full py-5 rounded-2xl bg-slate-900 dark:bg-white text-white dark:text-slate-900 font-black text-lg outline-none"
            >
              {'يلا نكمل شغل'}
            </button>
          </div>
        ) : (
          <div className="flex-1 overflow-y-auto px-4 py-4 flex flex-col gap-3 custom-scrollbar-slate">
            {restoreState.phase === 'error' && (
              <div
                role="alert"
                className="rounded-xl border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/40 p-4 text-sm font-black text-red-600 dark:text-red-400"
              >
                {ERROR_MESSAGES[restoreState.error]}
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

            <button
              type="button"
              onClick={() => void saveToPhone()}
              disabled={isBusy || restoreState.phase === 'error' || saved}
              className={`flex-[2] min-h-[220px] w-full rounded-3xl outline-none disabled:opacity-70 disabled:cursor-default flex flex-col items-center justify-center gap-4 px-6 py-6 ${
                saved
                  ? 'bg-emerald-500 dark:bg-emerald-600 text-white'
                  : 'bg-slate-900 dark:bg-slate-800 text-white dark:text-slate-100'
              }`}
            >
              <span
                className={`w-24 h-24 rounded-full border-4 flex items-center justify-center text-5xl font-black leading-none ${
                  saved
                    ? 'border-white/60 text-white'
                    : 'border-white/35 dark:border-white/25 text-white dark:text-slate-100'
                }`}
                aria-hidden="true"
              >
                {ringGlyph}
              </span>
              <span className="text-3xl font-black leading-snug text-center">{headline}</span>
              <span
                className={`text-base font-bold text-center ${
                  saved
                    ? 'text-white/85'
                    : urgentLine
                      ? 'text-amber-300 dark:text-amber-300'
                      : 'text-white/70 dark:text-slate-300'
                }`}
              >
                {saved ? asleepLine : awakeLine}
              </span>
            </button>

            <div className="flex gap-3">
              <button
                type="button"
                onClick={sendToWhatsapp}
                disabled={isBusy || restoreState.phase === 'error' || saved}
                className="flex-1 min-h-[100px] w-full rounded-2xl bg-[#25D366] text-white outline-none disabled:opacity-60 disabled:cursor-default flex flex-col items-center justify-center gap-1.5 px-4 py-4"
              >
                <span className="font-black text-lg leading-tight text-center">{'ابعت واتساب'}</span>
                <span className="text-xs font-bold text-white/85 text-center">{'نفس النسخة يتبعت واتساب'}</span>
              </button>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={isBusy}
                className="flex-1 min-h-[100px] w-full rounded-2xl border-2 border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-200 outline-none disabled:opacity-60 flex flex-col items-center justify-center gap-1.5 px-4 py-4"
              >
                <span className="text-3xl font-black leading-none" aria-hidden="true">↑</span>
                <span className="font-black text-base">{'ارجّع نسخة قديمة'}</span>
              </button>
            </div>
            {whatsappLine && (
              <div
                role="status"
                className={`rounded-xl border p-4 text-sm font-black text-center ${
                  isSharing
                    ? 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300'
                    : 'border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/40 text-amber-600 dark:text-amber-400'
                }`}
              >
                {whatsappLine}
              </div>
            )}
            {shareDiagnostic && (
              <div
                data-testid="share-diagnostic"
                className="text-center font-mono text-[10px] text-slate-400 dark:text-slate-500"
                dir="ltr"
              >
                {shareDiagnostic}
              </div>
            )}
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
      </div>
    );
  },
);
