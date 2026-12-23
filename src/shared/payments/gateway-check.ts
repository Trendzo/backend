/**
 * Ask the gateway what actually happened to an order's checkout, and settle anything it captured.
 *
 * Our own database is not the whole truth about an unpaid order: the customer can pay while the
 * webhook is delayed, lost, or failed 24 hours of retries. A sweep that cancels an unpaid order from
 * OUR rows alone would cancel an order the customer has paid for, and then refund them the money
 * they were about to be served for.
 *
 *   paid     — a capture was found and settled (or the order already had a succeeded payment): leave it
 *   unpaid   — the gateway positively reports no capture for any of the order's checkouts
 *   unknown  — the gateway could not be asked: the caller must NOT cancel
 *
 * A capture that fails verification (wrong amount / currency) is recorded as an orphan and refunded by
 * `settleGatewayCapture`; it does not make the order paid.
 */
import { and, eq, isNotNull } from 'drizzle-orm';
import type { db as Db } from '@/db/client.js';
import { payments } from '@/db/schema/index.js';
import { getGateway } from '@/shared/payments/gateway.js';
import { settleGatewayCapture } from '@/shared/payments/settle-gateway.js';

export type GatewayCheck = 'paid' | 'unpaid' | 'unknown';

export async function checkOrderAgainstGateway(database: typeof Db, orderId: string): Promise<GatewayCheck> {
  const rows = await database.query.payments.findMany({
    where: and(eq(payments.orderId, orderId), isNotNull(payments.gatewayOrderId)),
    columns: { status: true, gatewayOrderId: true },
  });
  if (rows.some((r) => r.status === 'succeeded')) return 'paid';

  const gatewayOrderIds = [...new Set(rows.map((r) => r.gatewayOrderId!))];
  const gateway = getGateway();
  try {
    for (const gatewayOrderId of gatewayOrderIds) {
      const captured = (await gateway.fetchOrderPayments(gatewayOrderId)).filter((p) => p.status === 'captured');
      for (const payment of captured) {
        await settleGatewayCapture(database, { gatewayOrderId, payment });
      }
    }
  } catch (err) {
    console.error(`[gateway-check] ${orderId}: ${(err as Error).message}`);
    return 'unknown';
  }

  const after = await database.query.payments.findFirst({
    where: and(eq(payments.orderId, orderId), eq(payments.status, 'succeeded')),
    columns: { id: true },
  });
  return after ? 'paid' : 'unpaid';
}
