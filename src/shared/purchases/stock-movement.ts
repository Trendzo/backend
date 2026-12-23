/**
 * Goods in from a supplier and goods back to them: stock, its ledger reason and the average cost, together.
 * Variants are locked in id order, and each moves once however many lines name it.
 */
import { asc, eq, inArray, sql } from 'drizzle-orm';
import { variantCosts, variants } from '@/db/schema/index.js';
import type { Tx } from '@/shared/db/executor.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { costAfterReceipt, costAfterReturn, setCost } from '@/shared/inventory/cost.js';
import { setStockContext } from '@/shared/inventory/stock-context.js';

export type GoodsLine = { variantId: string; qty: number; valuePaise: number };

export async function moveGoods(
  tx: Tx,
  direction: 'receive' | 'return',
  lines: readonly GoodsLine[],
  ref: { actorId: string; refKind: 'purchase_bill' | 'purchase_return'; refId: string },
): Promise<void> {
  const byVariant = new Map<string, { qty: number; valuePaise: number }>();
  for (const l of lines) {
    const sum = byVariant.get(l.variantId) ?? { qty: 0, valuePaise: 0 };
    byVariant.set(l.variantId, { qty: sum.qty + l.qty, valuePaise: sum.valuePaise + l.valuePaise });
  }
  if (byVariant.size === 0) return;
  const ids = [...byVariant.keys()];
  const locked = await tx
    .select({ id: variants.id, stock: variants.stock, reserved: variants.reserved, label: variants.attributesLabel })
    .from(variants)
    .where(inArray(variants.id, ids))
    .orderBy(asc(variants.id))
    .for('update');
  const costs = new Map(
    (await tx.select().from(variantCosts).where(inArray(variantCosts.variantId, ids))).map((c) => [c.variantId, c.costPaise]),
  );
  await setStockContext(tx, {
    reason: direction === 'receive' ? 'purchase_receipt' : 'purchase_return',
    actorKind: 'retailer',
    ...ref,
  });
  for (const v of locked) {
    const { qty, valuePaise } = byVariant.get(v.id)!;
    const cost = costs.get(v.id) ?? null;
    if (direction === 'return' && v.stock - v.reserved < qty) {
      throw AppError.conflict(
        ErrorCode.OutOfStock,
        `Only ${v.stock - v.reserved} of ${v.label} are free to return (the rest are sold or reserved)`,
      );
    }
    await tx
      .update(variants)
      .set({ stock: direction === 'receive' ? sql`${variants.stock} + ${qty}` : sql`${variants.stock} - ${qty}` })
      .where(eq(variants.id, v.id));
    if (direction === 'receive') await setCost(tx, v.id, costAfterReceipt(v.stock, cost, qty, valuePaise));
    else if (cost !== null) await setCost(tx, v.id, costAfterReturn(v.stock, cost, qty, valuePaise));
  }
}
