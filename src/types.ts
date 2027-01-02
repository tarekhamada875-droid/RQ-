/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Union of timestamp shapes accepted by the client's date helpers.
 *
 * Values can arrive as a Date, ISO string, epoch millis, or a timestamp-like
 * object ({ seconds, nanoseconds } / { toDate() }) from the Worker API.
 *
 * The runtime safety net is `safeDate()` in `utils/dates.ts` — it handles
 * all of these shapes and never throws. This type exists so TypeScript can
 * catch accidental field accesses on values that aren't actually timestamps.
 */
export type TimestampValue =
  | Date
  | { seconds: number; nanoseconds?: number }
  | { toDate: () => Date }
  | string
  | number
  | null;

export type EntityRole = 'admin' | 'delegate' | 'garage';

export type View = 'login' | 'garage' | 'admin_login' | 'admin_dashboard' | 'admin_garage_details' | 'admin_delegate_details' | 'delegate_dashboard';


export interface Garage {
  id: string;
  name: string;
  phone: string;
  pin?: string;
  ownerName?: string;
  ownerPin?: string;
  hourlyRate: number;
  overnightRate: number;
  createdAt: TimestampValue;
  isLocked?: boolean;
  isSuspended?: boolean;
  isDeleting?: boolean;
  lockReason?: string;
  lastRateChangeDate?: TimestampValue;
  totalAdminRevenue?: number;
  totalRevenue?: number;
  totalVehiclesOut?: number;
  /**
   * When the garage's subscription package expires (epoch ms; Cairo
   * end-of-day). The whole billing model after the prepaid-credit removal
   * (owner decision 2026-12-19): garages buy TIME, not credits. New
   * check-ins are refused once this passes; check-outs always work.
   */
  packageEndsAt?: TimestampValue;
  /** The id of the package currently stamped on the garage ('trial_2d' for the free trial). */
  packageId?: string | null;
  /** The display name of the currently stamped package. */
  packageName?: string | null;
  lastTransactionDate?: string; // YYYY-MM-DD
  checkInSound?: string;
  checkOutSound?: string;
  referredByGarageId?: string | null; // ID of referring garage
  referredByGarageName?: string | null; // Name of referring garage
  referrerId?: string | null; // ID of referring delegate
  shimmerColor?: string;
  activePlates?: Record<string, any>;
  carsInside?: number;
  createdByDelegateId?: string | null;
  createdByDelegateName?: string | null;
  hasMonthlySubscribers?: boolean;
  dailyCapacity?: number; // Daily car limit (50, 100, 150, or 0/undefined for unlimited)
  status?: 'pending' | 'approved' | 'rejected';
  isTrial?: boolean; // Server-owned trial-package indicator (2 free days)
}

export interface Delegate {
  id: string;
  name: string;
  phone: string;
  pin: string;
  role: 'delegate';
  isActive?: boolean;
  garageCount?: number;
  createdAt: TimestampValue;
  /** Legacy-named Worker balance for unsettled delegate commission; not gross recharge sales. */
  totalRechargedAmount?: number;
  /** Lifetime delegate commission earned, including the current unsettled balance. */
  totalCommissionEarned?: number;
  lastSettledAt?: TimestampValue;
}

export interface Subscriber {
  id: string;
  plateNumber: string;
  plateNumberRaw: string;
  ownerName: string;
  phone: string;
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  garageId: string;
  createdAt: TimestampValue;
}

export interface Vehicle {
  id: string;
  plateNumber: string;
  plateNumberRaw: string;
  entryTime: TimestampValue;
  exitTime?: TimestampValue;
  type: 'hourly' | 'overnight';
  garageId: string;
  status: 'inside' | 'outside';
  totalCost?: number;
  staffId?: string | null; // Stable entrant entity ID, not an identity-provider UID
  staffName?: string;
  enteredByEntityId?: string | null;
  enteredByRole?: 'admin' | 'garage' | null;
  enteredByUid?: string | null; // Audit metadata only; never correction authority
  isSubscriber?: boolean;
}

export interface SystemConfig {
  id?: string;
  adminColor?: string; // Persisted admin accent/shimmer color
  paymentWalletNumber?: string; // Wallet number shown to garage owners for manual transfers
  /** The admin-defined package catalog (id, name, days, price). */
  packages?: Array<{ id: string; name: string; days: number; priceEgp: number }>;
  updatedAt?: TimestampValue;
}

/**
 * One renewal request a garage owner sent straight to the admin (owner
 * decision 2027-01). One shape everywhere — pending queue, admin card, and
 * confirm dialog all render from this type. There is deliberately no
 * delegate field: the request carries no delegate identity, and commission
 * is derived from `garages.createdByDelegateId` on the server alone.
 */
export interface GaragePaymentRequest {
  id: string;
  garageId: string;
  garageName: string;
  packageId: string;
  packageName: string;
  days: number;
  priceEgp: number;
  /** The phone number the owner says they transferred from. */
  senderPhone: string;
  status: string;
  createdAt: number;
  reviewedAt: number | null;
  rejectionReason: string | null;
}
