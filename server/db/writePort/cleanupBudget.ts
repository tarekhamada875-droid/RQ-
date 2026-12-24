export const DEFAULT_CLEANUP_DELETE_BUDGET_PER_RUN = 1200;

export class CleanupDeleteBudget {
  remaining: number;
  capReached = false;

  constructor(raw?: string) {
    const value = raw === undefined || raw.trim() === '' ? DEFAULT_CLEANUP_DELETE_BUDGET_PER_RUN : Number(raw);
    this.remaining = Number.isFinite(value) ? Math.max(0, Math.floor(value)) : DEFAULT_CLEANUP_DELETE_BUDGET_PER_RUN;
  }

  currentLimit(): number {
    if (this.remaining === 0) this.capReached = true;
    return this.remaining;
  }

  consume(deleted: number): void {
    this.remaining = Math.max(0, this.remaining - deleted);
    if (this.remaining === 0 && deleted > 0) this.capReached = true;
  }
}
