/**
 * The one way a settlement and its entries are written — for an admin's upload and for the scheduled
 * API fetch alike — so both reach the reconciler in the same shape.
 */
import { paymentSettlementEntries, paymentSettlements } from '@/db/schema/index.js';
import type { Tx } from '@/shared/db/executor.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import type { SettlementEntry } from '@/shared/payments/gateway.js';

export async function createSettlement(
  tx: Tx,
  input: {
    gatewayName: string;
    cycleStart: Date;
    cycleEnd: Date;
    fileRef: string | null;
    uploadedBy: string;
    source: 'upload' | 'api';
    entries: SettlementEntry[];
  },
): Promise<{ id: string; entryCount: number }> {
  const id = newId(IdPrefix.PaymentSettlement);
  await tx.insert(paymentSettlements).values({
    id,
    gatewayName: input.gatewayName,
    cycleStart: input.cycleStart,
    cycleEnd: input.cycleEnd,
    fileRef: input.fileRef,
    uploadedByAdminId: input.uploadedBy,
    source: input.source,
  });
  // One line per gateway ref per settlement (the table enforces it); a repeat in a file is dropped.
  const seen = new Set<string>();
  const rows = input.entries.flatMap((e) => {
    if (seen.has(e.gatewayRef)) return [];
    seen.add(e.gatewayRef);
    return [
      {
        id: newId(IdPrefix.PaymentSettlementEntry),
        settlementId: id,
        gatewayRef: e.gatewayRef,
        kind: e.kind ?? ('payment' as const),
        amountPaise: e.amountPaise,
        currency: e.currency,
        feePaise: e.feePaise ?? 0,
        taxPaise: e.taxPaise ?? 0,
        txAt: e.txAt,
        raw: (e.raw ?? null) as Record<string, unknown> | null,
      },
    ];
  });
  if (rows.length > 0) await tx.insert(paymentSettlementEntries).values(rows);
  return { id, entryCount: rows.length };
}
