import { z } from 'zod';

export const CapabilityParam = z.object({ capability: z.string() });
export const ModeBody = z.object({ mode: z.enum(['open', 'locked']) });

/** `{ settingKey: value }`: each value is validated against that setting's own schema in the registry. */
export const SettingsPatchBody = z.record(z.string(), z.unknown());
