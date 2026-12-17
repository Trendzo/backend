import { z } from 'zod';

export const CapabilityParam = z.object({ capability: z.string() });
export const ModeBody = z.object({ mode: z.enum(['open', 'locked']) });

const CountLimit = z.number().int().min(0).max(1_000_000);
/** Partial update of the guest-mode knobs (admin portal -> Platform rules -> Guest mode). */
export const GuestModeBody = z
  .object({
    enabled: z.boolean(),
    maxProducts: z.number().int().min(1).max(50),
    maxMockupRuns: CountLimit,
    maxChatTurns: CountLimit,
    maxVoiceNotes: CountLimit,
    maxUploads: CountLimit,
    mintsPerIpPerDay: CountLimit,
    dailyMockupBudget: CountLimit,
    dailyChatTurnBudget: CountLimit,
    retentionDays: z.number().int().min(1).max(365),
  })
  .partial()
  .refine((b) => Object.keys(b).length > 0, { message: 'Nothing to update' });
