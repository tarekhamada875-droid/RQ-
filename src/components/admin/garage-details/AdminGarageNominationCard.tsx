/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import { UserPlus } from 'lucide-react';
import { Garage } from '../../../types';

interface AdminGarageNominationCardProps {
  garage: Garage;
  allGarages: Garage[];
  onSave: (referredGarage: Garage | null) => Promise<void>;
  isSaving: boolean;
}

/**
 * Nomination picker (owner decision 2026-12-17): the admin records which
 * existing garage brought this one. Every 10 paid days the nominated garage
 * buys after this moment earn its referrer 1 free day, granted by the server
 * automatically — so the reward clock intentionally starts at save time.
 */
export const AdminGarageNominationCard = ({ garage, allGarages, onSave, isSaving }: AdminGarageNominationCardProps) => {
  const [selectedId, setSelectedId] = useState<string>(garage.referredByGarageId ?? '');

  useEffect(() => {
    setSelectedId(garage.referredByGarageId ?? '');
  }, [garage.id, garage.referredByGarageId]);

  const candidates = allGarages.filter((g) => g.id !== garage.id);
  const changed = (selectedId || null) !== (garage.referredByGarageId ?? null);

  const handleSave = async () => {
    if (isSaving || !changed) return;
    const selected = candidates.find((g) => g.id === selectedId) ?? null;
    await onSave(selected);
  };

  return (
    <section>
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 px-4 py-3 space-y-2.5 elev-panel">
        <h3 className="text-[12.5px] font-black text-slate-900 dark:text-white flex items-center gap-2">
          <UserPlus className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
          <span>{'مين اللي رشّح الجراج ده؟'}</span>
        </h3>
        <p className="text-[10.5px] text-slate-500 dark:text-slate-400 leading-relaxed font-bold">
          {'كل 10 أيام يشتريها الجراج ده من الباقات = يوم مجاني يُضاف تلقائيًا للجراج اللي رشّحه'}
        </p>
        <div className="flex items-center gap-2">
          <select
            value={selectedId}
            onChange={(e) => setSelectedId(e.target.value)}
            disabled={isSaving}
            className="flex-1 min-h-11 px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-transparent text-sm font-bold text-slate-900 dark:text-white cursor-pointer disabled:opacity-50"
          >
            <option value="">{`— بدون ترشيح —`}</option>
            {candidates.map((g) => (
              <option key={g.id} value={g.id}>{g.name}</option>
            ))}
          </select>
          {changed && (
            <button
              type="button"
              onClick={handleSave}
              disabled={isSaving}
              className="min-h-11 px-4 rounded-xl bg-slate-900 dark:bg-amber-400 text-amber-400 dark:text-slate-950 text-xs font-black cursor-pointer disabled:opacity-50 shrink-0"
            >
              {isSaving ? '...' : 'حفظ الترشيح'}
            </button>
          )}
        </div>
      </div>
    </section>
  );
};
