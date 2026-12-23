import { z } from 'zod';
import { EmailSchema, PasswordSchema } from '@/shared/validation/common.js';

export const LoginBody = z.object({
  email: EmailSchema,
  password: PasswordSchema,
});


