import { z } from 'zod';

/** `dryRun` defaults to true: the safe call is the one you get by sending nothing. */
export const RepairOrderMoneyBody = z.object({
  dryRun: z.boolean().default(true),
});
