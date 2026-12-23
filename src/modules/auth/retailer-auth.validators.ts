import { z } from 'zod';
import { OtpLoginBody } from '@/shared/otp/body.js';
import { EmailSchema, PasswordSchema, StateCodeSchema } from '@/shared/validation/common.js';

/** Ask for an app device session (long-lived credential + silent token renewal). Web omits it. */
const AppFlag = { deviceSession: z.boolean().optional() };

export const RetailerLoginBody = z.object({ email: EmailSchema, password: PasswordSchema, ...AppFlag });
export const RetailerOtpLoginBody = OtpLoginBody.extend(AppFlag);

/** The app's device credential. */
export const DeviceCredentialBody = z.object({
  sessionId: z.string().min(8).max(64),
  secret: z.string().min(16).max(128),
});

export const StoreLocationBody = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  address: z.string().trim().min(3).max(300),
  pincode: z.string().trim().regex(/^\d{6}$/, 'Pincode must be 6 digits').optional(),
  stateCode: StateCodeSchema.optional(),
});

/**
 * Phone signup. The phone itself is proven by the OTP login that preceded this call: for an
 * unknown number it answers with a short-lived `signupToken`, which is the only way in.
 */
export const RetailerSignupBody = z.object({
  signupToken: z.string().min(20).max(4096),
  storeName: z.string().trim().min(2, 'Enter your store name').max(120),
  acceptLegal: z.literal(true, { errorMap: () => ({ message: 'Please accept the Terms and Privacy Policy' }) }),
  location: StoreLocationBody.optional(),
  /** A guest workspace to upgrade in place, so its drafts stay where they are. */
  guest: DeviceCredentialBody.optional(),
});
