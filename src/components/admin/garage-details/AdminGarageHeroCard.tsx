/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { Garage } from '../../../types';
import { safeDate } from '../../../utils/dates';
import { formatDisplayPin } from '../../../utils/pins';
import { selectGarageRates } from '../../../../shared/domain/garageRates';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

interface AdminGarageHeroCardProps {
  garage: Garage;
  /** Opens the PIN edit modal (the masked PIN's تعديل action). */
  onOpenEditPin: () => void;
}

/**
 * The wallet hero (owner pick, design «ب — الفلوس أولاً», 2026-12-17): the
 * days-remaining counter is the page's protagonist, color-coded green →
 * yellow → red. The owner PIN is masked by default — a screenshot of this
 * page must never leak a garage's credential.
 */
export const AdminGarageHeroCard = ({ garage, onOpenEditPin }: AdminGarageHeroCardProps) => {
  const [pinVisible, setPinVisible] = useState(false);
  const rehideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (rehideTimer.current) clearTimeout(rehideTimer.current);
  }, []);

  const revealPin = () => {
    setPinVisible(true);
    if (rehideTimer.current) clearTimeout(rehideTimer.current);
    rehideTimer.current = setTimeout(() => setPinVisible(false), 5000);
  };

  const endsAt = garage.packageEndsAt != null ? safeDate(garage.packageEndsAt).getTime() : null;
  const isExpired = endsAt != null && Date.now() >= endsAt;
  const daysRemaining = endsAt != null ? Math.max(0, Math.ceil((endsAt - Date.now()) / MS_PER_DAY)) : null;
  const daysClass = endsAt == null
    ? 'text-slate-500'
    : isExpired
      ? 'text-rose-400'
      : daysRemaining !== null && daysRemaining <= 5
        ? 'text-amber-300'
        : 'text-emerald-400';
  const rates = selectGarageRates(garage.hourlyRate, garage.overnightRate);

  const statusChip = garage.isLocked || garage.isSuspended
    ? <span className="chip" style={{ background: 'rgba(248,113,113,.15)', color: '#fca5a5' }}>موقوف</span>
    : <span className="chip" style={{ background: 'rgba(52,211,153,.12)', color: '#34d399' }}>نشط</span>;

  return (
    <div className="rounded-2xl px-5 py-4 space-y-3 elev-panel" style={{ background: '#0f172a' }}>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-base font-black text-white truncate">{garage.name}</div>
          <div className="text-[11px] font-bold text-slate-400 font-mono">{garage.phone || '—'}</div>
        </div>
        {statusChip}
      </div>

      <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] font-bold text-slate-300">
        {rates.hourlyRate > 0 && <span>{`ساعة ${rates.hourlyRate} ج.م`}</span>}
        {rates.overnightRate > 0 && <span>{`مبيت ${rates.overnightRate} ج.م`}</span>}
        {!rates.hasPaidRate && <span>{'لم تُحدّد تعريفة'}</span>}
      </div>

      <div>
        <div className="text-[10.5px] font-bold text-slate-400 mb-1">{'الوقت المتبقي في الباقة'}</div>
        {endsAt == null ? (
          <div className={`text-2xl font-black ${daysClass}`}>{'لا توجد باقة نشطة'}</div>
        ) : (
          <div className="flex items-end justify-between gap-3">
            <div className={`text-[42px] font-black leading-none ${daysClass}`}>
              {isExpired ? 'منتهية' : daysRemaining}
              {!isExpired && <span className="text-sm font-black text-slate-400 ms-1">{'يوم'}</span>}
            </div>
            <div className="text-[11px] font-bold text-slate-400 pb-1">
              {isExpired ? '' : `حتى ${safeDate(garage.packageEndsAt).toLocaleDateString('ar-EG')}`}
            </div>
          </div>
        )}
      </div>

      <div className="flex items-center justify-between gap-2 pt-1 border-t border-slate-800">
        <div className="flex items-center gap-1.5 text-[11px] font-bold text-slate-400">
          <span>{'رمز المالك'}</span>
          {pinVisible
            ? <span className="font-mono font-black text-slate-200">{formatDisplayPin(garage.pin || garage.ownerPin)}</span>
            : <span className="font-mono font-black text-slate-200 tracking-widest">{'•••••'}</span>}
          <button
            type="button"
            onClick={pinVisible ? () => setPinVisible(false) : revealPin}
            className="text-slate-400 cursor-pointer p-0.5"
            aria-label={pinVisible ? 'إخفاء الرمز' : 'إظهار الرمز'}
          >
            {pinVisible ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
          </button>
        </div>
        <button
          type="button"
          onClick={onOpenEditPin}
          className="text-[11px] font-black text-slate-300 cursor-pointer"
        >
          {'تعديل'}
        </button>
      </div>
    </div>
  );
};
