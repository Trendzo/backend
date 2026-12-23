import { z } from 'zod';

export const HardwareKeyChallengeBody = z.object({
  adminId: z.string(),
});
