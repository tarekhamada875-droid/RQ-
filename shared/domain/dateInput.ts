/**
 * Values a date can arrive as: ISO string, epoch millis, Date, or a
 * structural { seconds, nanoseconds } / { toDate() } object.
 */
export interface DateLike {
  toDate?: () => Date;
  seconds?: number;
  nanoseconds?: number;
}

export type DateInput = string | number | Date | DateLike | null | undefined;
