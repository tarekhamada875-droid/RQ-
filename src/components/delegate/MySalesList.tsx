import type { DelegatePackageSale } from '../../services/delegateService';
import { formatNumberEn } from '../../utils/money';

interface MySalesListProps {
  mySales: DelegatePackageSale[];
}

export const MySalesList = ({ mySales }: MySalesListProps) => {
  if (mySales.length === 0) return null;

  return (
    <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 space-y-2 elev-panel">
      <h3 className="text-[12.5px] font-black text-slate-900 dark:text-white">{'سجل مبيعاتك'}</h3>
      <ul className="space-y-2">
        {mySales.map((sale) => (
          <li key={sale.id} className="flex items-center justify-between gap-3 border-b border-slate-100 dark:border-slate-800 pb-2 last:border-0 last:pb-0">
            <div className="min-w-0">
              <p className="text-[13px] font-black text-slate-900 dark:text-white truncate">{sale.packageName || 'باقة'}</p>
              <p className="text-[11px] font-bold text-slate-400 truncate">{sale.garageName}</p>
            </div>
            <div className="text-left shrink-0">
              <p className="text-sm font-black font-mono text-amber-600 dark:text-amber-400 leading-none">{`${formatNumberEn(sale.priceEgp)} ج.م`}</p>
              <p className="text-[10px] font-bold text-slate-400 mt-1">
                {new Date(sale.createdAt).toLocaleDateString('ar-EG')}
              </p>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
};
