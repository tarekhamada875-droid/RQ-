/**
 * Box counter service — the phone's side of the bank counter (local-first
 * Phase 2 client half).
 *
 * cut:   POST /api/garages/box/cut    — the ENTIRE wallet becomes one signed
 *        box stored in the notebook. The server wallet goes to 0.
 * settle:POST /api/garages/box/settle — the burned list (seq → plate) is
 *        handed back, unused chips refund to the wallet, the box retires.
 *
 * Both are idempotent on the server; the client only calls them from
 * online moments, never during car work (gate and bank are separate doors).
 */

import { apiFetch } from '../api/apiClient';
import { generateIdempotencyKey } from '../types/apiContracts';
import { getCanonicalSessionId } from '../services/deviceSession';
import { notifyNotebookChanged } from './notebookEvents';
import type { ChipBoxState, NotebookStorage } from './types';

interface CutResponse {
  success: boolean;
  data: {
    boxId: string;
    token: string;
    chips: number;
    chipsBurned?: number;
    deviceId: string;
    credits: number;
    existing?: boolean;
  };
}

interface SettleResponse {
  success: boolean;
  data: {
    boxId: string;
    settled: boolean;
    alreadySettled?: boolean;
    chipsBurned: number;
    chipsReturned?: number;
    creditsReturned?: number;
  };
}

/**
 * Adopt a server box into the notebook. On the safe re-cut path the server
 * hands back an existing box whose burned chips the phone cannot name, so
 * the lowest seqs are adopted as burned — the remaining chips (the actual
 * money) stay exactly correct for settle.
 */
function boxFromCutResult(result: CutResponse['data'], now: number): ChipBoxState {
  const burnedCount = result.existing ? Math.max(0, Number(result.chipsBurned ?? 0)) : 0;
  const burnedSeqs = Array.from({ length: Math.min(burnedCount, result.chips) }, (_, i) => i + 1);
  const burnedPlates: Record<number, string> = {};
  for (const seq of burnedSeqs) burnedPlates[seq] = '';
  return {
    boxId: result.boxId,
    token: result.token,
    chips: result.chips,
    deviceId: result.deviceId || getCanonicalSessionId(),
    issuedAt: now,
    burnedSeqs,
    burnedPlates
  };
}

/** Turn the garage's ENTIRE wallet into one signed box for this device. */
export async function cutChipBox(storage: NotebookStorage): Promise<{ ok: true; box: ChipBoxState; walletAfter: number } | { ok: false; error: unknown }> {
  const now = Date.now();
  try {
    const res = await apiFetch<CutResponse>('/api/garages/box/cut', {
      method: 'POST',
      body: {
        deviceId: getCanonicalSessionId(),
        idempotencyKey: generateIdempotencyKey('box_cut')
      }
    });
    const box = boxFromCutResult(res.data, now);
    await storage.putBox(box);
    notifyNotebookChanged();
    return { ok: true, box, walletAfter: res.data.credits ?? 0 };
  } catch (err) {
    return { ok: false, error: err };
  }
}

/** Hand the active box back: burned list validated, unused chips refund. */
export async function settleChipBox(
  storage: NotebookStorage
): Promise<{ ok: true; chipsReturned: number } | { ok: false; error: unknown }> {
  const box = await storage.getBox();
  if (!box) return { ok: true, chipsReturned: 0 };
  const burned = box.burnedSeqs.map((seq) => ({ seq, plateRaw: box.burnedPlates[seq] || '' }));
  try {
    const res = await apiFetch<SettleResponse>('/api/garages/box/settle', {
      method: 'POST',
      body: {
        boxId: box.boxId,
        token: box.token,
        burned,
        idempotencyKey: generateIdempotencyKey('box_settle')
      }
    });
    if (!res.data?.settled) return { ok: false, error: 'BOX_SETTLE_FAILED' };
    await storage.clearBox();
    notifyNotebookChanged();
    return { ok: true, chipsReturned: res.data.chipsReturned ?? 0 };
  } catch (err) {
    return { ok: false, error: err };
  }
}

/**
 * Bank-desk bridge: a server operation that debits the wallet (subscriber
 * add/renewal) cannot run while the wallet lives in a box — the wallet is 0
 * by design. Settling the active box hands the burned list home and refunds
 * every unused chip, so the wallet is whole again and the debit can happen.
 * Best-effort: when it fails (offline), the box stays intact and the debit
 * fails with its normal insufficient-credit error — nothing is lost, the
 * next online moment retries the settle.
 */
export async function settleActiveBoxForBankDebit(storage: NotebookStorage): Promise<void> {
  const box = await storage.getBox();
  if (!box) return;
  await settleChipBox(storage);
}
