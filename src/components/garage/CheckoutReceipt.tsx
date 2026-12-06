import { memo, useRef, useState, useEffect } from 'react';
import { LogOut, Trash2, PencilLine, X, Repeat } from 'lucide-react';
import { Spinner } from '../ui/Spinner';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { normalizeDigits } from '../../utils/plates';
import { safeDate, formatEntryTimeParts, AR_DAY } from '../../utils/dates';
import { calculateCost } from '../../utils/cost';
import { VEHICLE_COST_GRACE_WINDOW_MS } from '../../utils/limits';
import { formatArabicDigits } from '../../utils/plates';
import { useServerTimeNow } from '../../hooks/serverTimeContext';
import type { Vehicle, Garage } from '../../types';

interface CheckoutReceiptProps {
  vehicle: Vehicle;
  garage: Garage;
  /** Parent wires this to the vehicle-ops context (sets selectedVehicle,
   *  then confirmCheckOut) — same authority chain as the old modal.
   *  priceOverride: entrant-discount chosen on the receipt (owner decision
   *  2026-12-06); the Worker re-validates it against the computed cost and
   *  writes an activity_logs audit entry for every override. */
  onConfirm: (vehicle: Vehicle, priceOverride?: number) => void;
  onDelete: (vehicle: Vehicle) => void;
  /** Entry-type correction (parked item #2, owner 2026-12-06): switch an
   *  inside car's tariff type while the Worker preserves the original
   *  entryTime. Omit to hide the chip (e.g. flows without the authority). */
  onChangeType?: (vehicle: Vehicle, newType: 'hourly' | 'overnight') => void;
  isLoading: boolean;
  loadingType: string | null;
  /** Tap-guard (owner report 2026-12-05): the receipt appears exactly
   *  where the typing finger just was, so a reflex tap lands on خروج.
   *  For this long after the receipt mounts the action row swallows all
   *  taps (visually muted while doing so). 0 disables it (tests). */
  coolDownMs?: number;
}

const DEFAULT_TAP_COOL_DOWN_MS = 700;

const ARMED_LABEL = '\u0627\u0636\u063a\u0637 \u062a\u0627\u0646\u064a \u0644\u0644\u062a\u0623\u0643\u064a\u062f';
const BASE_LABEL = '\u062e\u0631\u0648\u062c';
const DELETE_ARMED_LABEL = '\u062a\u0623\u0643\u064a\u062f \u0627\u0644\u062d\u0630\u0641';
const CHANGE_TYPE_LABEL = 'تغيير النوع';
const TYPE_LABELS: Record<'hourly' | 'overnight', string> = {
  hourly: 'ساعة',
  overnight: 'مبيت',
};
const EDIT_PRICE_LABEL = '\u062a\u0639\u062f\u064a\u0644 \u0627\u0644\u0633\u0639\u0631';
const CLEAR_OVERRIDE_LABEL = '\u0625\u0644\u063a\u0627\u0621 \u0627\u0644\u062a\u0639\u062f\u064a\u0644';
const OVERRIDDEN_TAG = '\u0633\u0639\u0631 \u0645\u0639\u062f\u0644';
const EDIT_DIALOG_TITLE = '\u062a\u0639\u062f\u064a\u0644 \u0633\u0639\u0631 \u0627\u0644\u062e\u0631\u0648\u062c';
const EDIT_DIALOG_CONFIRM = '\u062a\u0637\u0628\u064a\u0642';
const EDIT_DIALOG_CANCEL = '\u0631\u062c\u0648\u0639';
const EDIT_ERROR_LABEL = '\u0627\u0644\u0633\u0639\u0631 \u0644\u0627\u0632\u0645 \u064a\u0643\u0648\u0646 \u0628\u064a\u0646 0 \u0648\u0627\u0644\u0633\u0639\u0631 \u0627\u0644\u0645\u062d\u0633\u0648\u0628';

/**
 * CheckoutReceipt — the in-place checkout ticket.
 *
 * Owner design pick 13 (2026-12-05, "الشرائط الزاحفة"): giant sun-readable
 * price with the currency to its left and the duration as a highlighted
 * green pill.
 * Owner layout pick "الرف المنفصل" (2026-12-05): the actions leave the receipt
 * paper entirely — they stand as a slim detached rail on the LEFT side
 * (RTL), delete on TOP and checkout UNDERNEATH, so the dangerous action is
 * farthest from the typing finger and the paper stays clean. Checkout
 * Owner meta pick ٤ (2026-12-05): the arrival time becomes a tiny
 * cash-receipt header line above the price and the duration pill stands
 * alone, centered, under the price — no more two-element row fighting
 * over the narrowed paper.
 * Checkout keeps the brand-orange candy stripes crawling inside it. Confirming
 * slams a green seal across the whole receipt ("✓ تم الخروج").
 *
 * Business rules (delete-anytime / cost-grace), enforced identically server-side:
 *  - deletion is allowed at ANY age after check-in (owner rule 2026-12-05,
 *    the old 5-minute window is gone) and erases the visit as if the car
 *    never existed; entrant-only; the Worker enforces the same and
 *    deletion never returns credit.
 *  - while the visit is inside the FREE cost-grace window the price is
 *    definitionally 0 (owner report 2026-12-05): the checkout button does
 *    not appear at all — the delete button stands alone and IS the way
 *    out, erasing the mistaken entry as if it never existed. Checkout
 *    reappears live the moment the grace window passes and the price
 *    goes positive. Subscribers always keep checkout (their price panel
 *    reads مشترك شهري, never a bare 0).
 *  - cost preview mirrors the Worker via calculateCost.
 *  - both actions are two-step (tap → armed → tap again, 10s auto-revert)
 *    so neither checkout nor an irreversible delete can happen by accident.
 */
export const CheckoutReceipt = memo(function CheckoutReceipt({
  vehicle,
  garage,
  onConfirm,
  onDelete,
  onChangeType,
  isLoading,
  loadingType,
  coolDownMs = DEFAULT_TAP_COOL_DOWN_MS,
}: CheckoutReceiptProps) {
  const now = useServerTimeNow();
  const entryDate = vehicle.entryTime ? safeDate(vehicle.entryTime) : now;
  const diffMs = Math.max(0, now.getTime() - entryDate.getTime());
  const canDelete = vehicle.enteredByEntityId === garage.id && vehicle.enteredByRole === 'garage';

  const [armed, setArmed] = useState(false);
  const [deleteArmed, setDeleteArmed] = useState(false);
  const [stamped, setStamped] = useState(false);
  const [cooling, setCooling] = useState(coolDownMs > 0);
  // Manual price override (owner decision 2026-12-06): entrant may charge
  // LESS than the computed price at checkout, never more. null = computed
  // price; a number (including 0) = the discounted charge.
  const [priceOverride, setPriceOverride] = useState<number | null>(null);
  const [isEditOpen, setIsEditOpen] = useState(false);
  const [editInput, setEditInput] = useState('');
  const [editError, setEditError] = useState('');
  const [typeArmed, setTypeArmed] = useState(false);
  const timerRef = useRef<NodeJS.Timeout | null>(null);
  const typeTimerRef = useRef<NodeJS.Timeout | null>(null);
  const deleteTimerRef = useRef<NodeJS.Timeout | null>(null);

  useEffect(() => {
    if (coolDownMs <= 0) return;
    const t = setTimeout(() => setCooling(false), coolDownMs);
    return () => clearTimeout(t);
  }, [coolDownMs]);

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
    if (deleteTimerRef.current) clearTimeout(deleteTimerRef.current);
    if (typeTimerRef.current) clearTimeout(typeTimerRef.current);
  }, []);

  // A different car occupying the receipt slot must not inherit the
  // previous car's discount, open dialog, or armed type toggle.
  useEffect(() => {
    setPriceOverride(null);
    setIsEditOpen(false);
    setEditError('');
    setTypeArmed(false);
  }, [vehicle.id]);

  const handleCheckout = () => {
    if (cooling || isLoading || stamped) return;
    if (!armed) {
      if (timerRef.current) clearTimeout(timerRef.current);
      setArmed(true);
      timerRef.current = setTimeout(() => setArmed(false), 10000);
      return;
    }
    if (timerRef.current) clearTimeout(timerRef.current);
    setStamped(true);
    onConfirm(vehicle, priceOverride ?? undefined);
  };

  // Deletion is irreversible and now legal at any age — it gets the same
  // two-step arm as checkout so a mistap can never erase a visit.
  const handleDelete = () => {
    if (cooling || isLoading || stamped || !canDelete) return;
    if (!deleteArmed) {
      if (deleteTimerRef.current) clearTimeout(deleteTimerRef.current);
      setDeleteArmed(true);
      deleteTimerRef.current = setTimeout(() => setDeleteArmed(false), 10000);
      return;
    }
    if (deleteTimerRef.current) clearTimeout(deleteTimerRef.current);
    onDelete(vehicle);
  };

  const computedCost = calculateCost(vehicle, garage, now);
  // The displayed/charged price honors a validated manual override.
  const cost = priceOverride ?? computedCost;
  // Owner report 2026-12-05: a 0 price must never offer a checkout — inside
  // the grace window the only correct exit is the delete-as-if-never-existed
  // gesture. Subscribers are excluded (their price panel is not a 0 price).
  const isFreeGraceExit = !vehicle.isSubscriber && diffMs < VEHICLE_COST_GRACE_WINDOW_MS;
  // The edit chip exists only when there is a real price to discount:
  // subscribers have no price at all and the grace window is definitionally 0.
  const canEditPrice = !vehicle.isSubscriber && computedCost > 0 && !stamped;

  const openEditDialog = () => {
    setEditInput(String(computedCost));
    setEditError('');
    setIsEditOpen(true);
  };

  // Entry-type correction (parked item #2): the chip arms to the OTHER
  // type with a live price preview, then confirms on the second tap —
  // the same two-step language as checkout and delete. The Worker
  // preserves the original entryTime; only the tariff definition changes.
  const targetType: 'hourly' | 'overnight' = vehicle.type === 'overnight' ? 'hourly' : 'overnight';
  const canChangeType = Boolean(onChangeType) && !vehicle.isSubscriber && !stamped &&
    vehicle.enteredByEntityId === garage.id && vehicle.enteredByRole === 'garage';
  const typePreviewCost = calculateCost({ ...vehicle, type: targetType }, garage, now);

  const handleTypeChip = () => {
    if (cooling || isLoading || stamped || !onChangeType) return;
    if (!typeArmed) {
      if (typeTimerRef.current) clearTimeout(typeTimerRef.current);
      setTypeArmed(true);
      typeTimerRef.current = setTimeout(() => setTypeArmed(false), 10000);
      return;
    }
    if (typeTimerRef.current) clearTimeout(typeTimerRef.current);
    setTypeArmed(false);
    onChangeType(vehicle, targetType);
  };

  const applyEdit = () => {
    const normalized = normalizeDigits(editInput).trim();
    const parsed = Number(normalized);
    if (normalized === '' || !Number.isFinite(parsed) || parsed < 0 || parsed > computedCost) {
      setEditError(EDIT_ERROR_LABEL);
      return; // dialog stays open — the parent owns `isOpen`
    }
    setPriceOverride(Math.round(parsed * 100) / 100);
    setIsEditOpen(false);
  };
  const totalMinutes = Math.floor(diffMs / 60000);
  const totalHours = Math.floor(totalMinutes / 60);
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  const minutes = totalMinutes % 60;
  const duration = days > 0
    ? `${formatArabicDigits(days)} ${AR_DAY(days)}${hours > 0 ? ` ${formatArabicDigits(hours)} \u0633` : ''}${minutes > 0 ? ` ${formatArabicDigits(minutes)} \u062f` : ''}`
    : hours > 0
      ? `${formatArabicDigits(hours)} \u0633${minutes > 0 ? ` ${formatArabicDigits(minutes)} \u062f` : ''}`
      : `${formatArabicDigits(minutes)} \u062f`;
  const parts = formatEntryTimeParts(vehicle.entryTime || now, now);

  return (
    <div
      className={`self-contained mt-2 checkout-receipt-in w-full flex flex-row items-stretch gap-2.5 select-none relative overflow-hidden${stamped ? ' receipt-stamped' : ''}`}
    >
      {/* THE paper — price + facts only, nothing else touches it. */}
      <div className="flex-1 min-w-0 rounded-2xl border-2 border-slate-900 dark:border-black bg-[#faf9f6] dark:bg-slate-900 px-4 pt-5 pb-4 flex flex-col gap-4 justify-center relative overflow-hidden">
        {/* Receipt header — owner meta pick ٤ (2026-12-05): the arrival time as
            a tiny cash-receipt header line above the price. */}
        <div className="flex justify-center items-center text-[10.5px] text-slate-400 dark:text-slate-500 font-black tracking-wide border-b border-dashed border-slate-200 dark:border-slate-700 pb-1.5 tabular-nums">
          <span>{'دخول'}</span>
          <span className="px-1.5 opacity-60">{'·'}</span>
          <span>{parts.isToday ? 'اليوم' : parts.sub}</span>
          <span className="px-1.5 opacity-60">{'·'}</span>
          <span>{parts.main}</span>
        </div>

        {/* THE price — huge, centered, currency to its left, sun-readable. */}
        {vehicle.isSubscriber ? (
          <div className="flex flex-col items-center leading-none">
            <span className="text-4xl font-black text-amber-600 dark:text-amber-400">
              {'مشترك شهري'}
            </span>
            <span className="text-xs font-bold text-slate-400 dark:text-slate-500 mt-2">
              {'مفيش رسوم خروج'}
            </span>
          </div>
        ) : (
          <div className="flex flex-col items-center leading-none">
            <div className="flex items-baseline justify-center gap-2.5">
              <p className="text-[clamp(104px,32vw,140px)] font-black text-slate-900 dark:text-white font-mono tabular-nums leading-none text-center tracking-[-2px]">
                {formatArabicDigits(cost)}
              </p>
            <span className="text-[28px] font-black text-slate-500 dark:text-slate-400">
              {'ج.م'}
            </span>
            </div>
            {priceOverride !== null && (
              <span className="mt-1.5 inline-flex items-center bg-slate-900 text-white rounded-full px-2.5 py-0.5 text-[11px] font-black tracking-wide">
                {OVERRIDDEN_TAG}
              </span>
            )}
          </div>
        )}

        {/* Duration pill stands alone, centered — owner meta pick ٤ (2026-12-05). */}
        <div className="flex justify-center">
          <span className="inline-flex items-center bg-amber-600 text-white rounded-full px-4 py-2 text-[17px] font-black tabular-nums shadow-sm">
            {duration}
          </span>
        </div>

        {/* Manual price override chip (owner decision 2026-12-06): a tiny
            dotted-underline affordance under the pill — invisible until you
            need it, so the receipt stays clutter-free. */}
        {(canEditPrice || canChangeType) && (
          <div className="flex justify-center items-center gap-4">
            {canEditPrice && (
              <button
                type="button"
                onClick={() => (priceOverride !== null ? setPriceOverride(null) : openEditDialog())}
                disabled={cooling || isLoading}
                aria-label={priceOverride !== null ? CLEAR_OVERRIDE_LABEL : EDIT_PRICE_LABEL}
                className="inline-flex items-center gap-1 text-[12px] font-black text-slate-500 dark:text-slate-400 underline decoration-dotted decoration-slate-400 underline-offset-4 cursor-pointer disabled:opacity-50 active:opacity-70"
              >
                {priceOverride !== null ? <X className="w-3.5 h-3.5" /> : <PencilLine className="w-3.5 h-3.5" />}
                <span>{priceOverride !== null ? CLEAR_OVERRIDE_LABEL : EDIT_PRICE_LABEL}</span>
              </button>
            )}
            {canChangeType && (
              <button
                type="button"
                onClick={handleTypeChip}
                disabled={cooling || isLoading}
                aria-label={typeArmed
                  ? `تأكيد تغيير النوع إلى ${TYPE_LABELS[targetType]}`
                  : CHANGE_TYPE_LABEL}
                className={`inline-flex items-center gap-1 text-[12px] font-black underline decoration-dotted underline-offset-4 cursor-pointer disabled:opacity-50 active:opacity-70 ${typeArmed ? 'receipt-pop receipt-halo-o bg-amber-600 text-white rounded-full px-3 py-1 no-underline' : 'text-slate-500 dark:text-slate-400 decoration-slate-400'}`}
              >
                {isLoading && loadingType === 'changeType' ? (
                  <Spinner className="!text-slate-500 dark:!text-slate-400" />
                ) : (
                  <Repeat className="w-3.5 h-3.5" />
                )}
                <span className="tabular-nums">
                  {isLoading && loadingType === 'changeType'
                    ? ''
                    : typeArmed
                      ? `${TYPE_LABELS[targetType]} · ${formatArabicDigits(typePreviewCost)} ج.م؟`
                      : CHANGE_TYPE_LABEL}
                </span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* The detached rail — owner layout pick "الرف المنفصل" (2026-12-05):
          both actions stand vertically to the LEFT of the paper (RTL): delete
          on TOP, checkout UNDERNEATH. Owner pick 2 "النموّ" states:
          checkout is brand orange, delete is dark ink; arming a button GROWS
          it with a pop + pulsing halo (orange ring for checkout, red for
          delete) while the sibling dims and shrinks — every state is
          unmistakable. While the tap-guard is active the rail is muted and
          swallows taps. */}
      <div
        className={`w-20 shrink-0 rounded-2xl border-2 border-slate-900 dark:border-black bg-white dark:bg-slate-800 p-2 shadow-md flex flex-col gap-2.5${cooling ? ' pointer-events-none opacity-60' : ''}`}
        aria-disabled={cooling}
      >
        <button
          onClick={handleDelete}
          disabled={isLoading || !canDelete}
          aria-label={'حذف العربية (دخول غلط)'}
          className={`receipt-armable tactile-press touch-manipulation ${isFreeGraceExit ? 'flex-1 min-h-[64px]' : 'flex-[0.8_1_0%] min-h-[52px]'} rounded-xl font-black flex flex-col items-center justify-center gap-1 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${deleteArmed ? 'receipt-pop receipt-halo-r bg-red-700 text-white' : `bg-slate-900 dark:bg-slate-700 text-white${armed ? ' receipt-dim' : ''}`}`}
        >
          {isLoading && loadingType === 'delete' ? (
            <Spinner className="!text-white" />
          ) : (
            <Trash2 className="w-5 h-5" />
          )}
          <span className="text-[10px] leading-tight text-center">{deleteArmed ? DELETE_ARMED_LABEL : 'حذف'}</span>
        </button>
        {!isFreeGraceExit && (
        <button
          onClick={handleCheckout}
          disabled={isLoading}
          aria-label={armed ? `تأكيد خروج السيارة ${vehicle.plateNumber}` : 'بدء تأكيد خروج السيارة'}
          className={`receipt-armable tactile-press touch-manipulation relative overflow-hidden flex-1 min-h-[64px] rounded-xl text-white font-black flex items-center justify-center cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${armed ? 'receipt-pop receipt-halo-o bg-gradient-to-b from-slate-700 to-slate-900' : `bg-amber-500${deleteArmed ? ' receipt-dim' : ''}`}`}
        >
          <span className="receipt-stripes" aria-hidden="true" />
          <span className="relative z-[1] flex flex-col items-center justify-center gap-1 px-0.5">
            {isLoading && loadingType === 'checkout' ? (
              <Spinner className="!text-white" />
            ) : (
              <LogOut className="w-6 h-6 stroke-[3] text-white" />
            )}
            <span className={armed ? 'text-[10.5px] leading-tight text-center' : 'text-base'}>
              {isLoading && loadingType === 'checkout' ? '' : armed ? ARMED_LABEL : BASE_LABEL}
            </span>
          </span>
        </button>
        )}
      </div>

      {/* Manual price override dialog — owner decision 2026-12-06. Discount
          only (0..computedCost); the Worker re-validates and audits. */}
      <ConfirmDialog
        isOpen={isEditOpen}
        tone="warning"
        title={EDIT_DIALOG_TITLE}
        message={
          <span className="tabular-nums">
            {'السعر المحسوب'}:{' '}
            {formatArabicDigits(computedCost)} {'ج.م'}
          </span>
        }
        confirmText={EDIT_DIALOG_CONFIRM}
        cancelText={EDIT_DIALOG_CANCEL}
        onConfirm={applyEdit}
        onCancel={() => setIsEditOpen(false)}
      >
        <div className="flex flex-col items-stretch gap-1">
          <input
            type="text"
            inputMode="decimal"
            dir="ltr"
            value={editInput}
            onChange={(e) => {
              setEditInput(e.target.value);
              setEditError('');
            }}
            aria-label={EDIT_DIALOG_TITLE}
            className="w-full rounded-xl border-2 border-slate-200 dark:border-slate-600 bg-white dark:bg-slate-900 px-4 py-3 text-center text-2xl font-black font-mono tabular-nums text-slate-900 dark:text-white outline-none focus:border-amber-500"
          />
          {editError && (
            <span role="alert" className="text-xs font-bold text-red-600 dark:text-red-400 text-center">
              {editError}
            </span>
          )}
        </div>
      </ConfirmDialog>

      {/* Slam seal — the payoff across the WHOLE receipt. */}
      <div className="receipt-seal-overlay" role="status">
        <div className="receipt-seal text-center">
          <span className="block text-2xl font-black">
            {'\u2713 \u062a\u0645 \u0627\u0644\u062e\u0631\u0648\u062c'}
          </span>
          <span className="block text-xs font-bold text-slate-500 dark:text-slate-400 mt-1 tabular-nums">
            {vehicle.isSubscriber
              ? '\u0645\u0634\u062a\u0631\u0643 \u0634\u0647\u0631\u064a'
              : `${formatArabicDigits(cost)} \u062c.\u0645 \u00b7 ${duration}`}
          </span>
        </div>
      </div>
    </div>
  );
});

CheckoutReceipt.displayName = 'CheckoutReceipt';
