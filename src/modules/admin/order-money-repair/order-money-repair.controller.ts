/**
 * Admin: repair money stranded by the pre-atomic order lifecycle (delivered COD still pending,
 * cancelled-and-paid with no refund, redeemed points never restored). See `repairStrandedOrderMoney`.
 */
import type { z } from 'zod';
import { db } from '@/db/client.js';
import { recordAudit } from '@/shared/audit.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import { ok } from '@/shared/http/envelope.js';
import { repairStrandedOrderMoney } from '@/shared/orders/repair-money.js';
import type { RepairOrderMoneyBody } from './order-money-repair.validators.js';

export async function repairOrderMoney(input: {
  auth: AccessTokenPayload;
  body: z.infer<typeof RepairOrderMoneyBody>;
}) {
  const report = await repairStrandedOrderMoney(db, { dryRun: input.body.dryRun });
  // A dry run changes nothing, so it leaves no audit row; a real run records what it did.
  if (!input.body.dryRun) {
    await db.transaction((tx) =>
      recordAudit(
        {
          actor: input.auth,
          action: 'orders.repair_money',
          resourceKind: 'order',
          after: {
            codSettled: report.codSettled.length,
            cancelRefunds: report.cancelRefunds.length,
            pointsRestored: report.pointsRestored.length,
            failed: report.failed.length,
          },
        },
        { tx },
      ),
    );
  }
  return ok(report);
}
