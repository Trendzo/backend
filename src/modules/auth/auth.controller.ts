import { eq } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '@/db/client.js';
import {
  adminAccounts,
  consumers,
  deliveryAgents,
} from '@/db/schema/index.js';
import { env } from '@/config/env.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import { signAccessToken } from '@/shared/auth/jwt.js';
import { verifyPassword } from '@/shared/auth/password.js';
import type { OtpLoginBody } from '@/shared/otp/body.js';
import { verifyOtpPhone } from '@/shared/otp/index.js';
import { isUniqueViolation } from '@/shared/db/errors.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { grantWelcomePoints } from '@/shared/loyalty/engagement.js';
import { insertConsumer } from '@/shared/referrals/code.js';
import type { LoginBody } from './auth.validators.js';

/**
 * Auth controller. Three identity domains; each login produces a token tagged with `kind`
 * so middleware can keep them strictly separate. No refresh tokens for MVP — access tokens
 * carry the configured longer expiry, frontend re-logs in on expiry.
 */

export async function adminLogin(input: { body: z.infer<typeof LoginBody> }) {
  const { email, password } = input.body;
  const admin = await db.query.adminAccounts.findFirst({
    where: eq(adminAccounts.email, email),
  });
  if (!admin) {
    throw new AppError(401, ErrorCode.InvalidCredentials, 'Email or password is incorrect');
  }
  if (admin.status !== 'active') {
    throw new AppError(403, ErrorCode.Forbidden, 'Admin account is revoked');
  }
  const passwordOk = await verifyPassword(password, admin.passwordHash);
  if (!passwordOk) {
    throw new AppError(401, ErrorCode.InvalidCredentials, 'Email or password is incorrect');
  }
  const token = signAccessToken({ sub: admin.id, kind: 'admin', subRole: admin.subRole });
  return ok({
    token,
    admin: {
      id: admin.id,
      email: admin.email,
      subRole: admin.subRole,
    },
  });
}

function shapeConsumer(c: typeof consumers.$inferSelect) {
  return {
    id: c.id,
    phone: c.phone,
    name: c.name,
    email: c.email,
    genderPreference: c.genderPreference,
    referralCode: c.referralCode,
    // Order placement snapshots require both; the app routes incomplete profiles
    // through the complete-profile step before checkout.
    profileComplete: !!(c.name && c.email),
  };
}

/**
 * Consumer phone-OTP login (MSG91). The client completes the OTP flow against MSG91's
 * widget API and posts the resulting access token here; we re-verify it server-side,
 * then find-or-create the consumer by verified phone. Login and signup are the same
 * endpoint — first OTP verify creates the account.
 */
export async function consumerOtpLogin(input: { body: z.infer<typeof OtpLoginBody> }) {
  const phone = await verifyOtpPhone(input.body.accessToken, {
    audience: 'consumer',
    format: 'national',
    provider: input.body.provider,
  });

  let consumer = await db.query.consumers.findFirst({
    where: eq(consumers.phone, phone),
  });

  if (!consumer) {
    try {
      // The account and its welcome bonus commit together or not at all.
      consumer = await db.transaction(async (tx) => {
        const created = await insertConsumer(tx, { id: newId(IdPrefix.Consumer), phone, status: 'active' });
        await grantWelcomePoints(tx, created.id);
        return created;
      });
    } catch (err) {
      // Two first-logins racing on the same phone — the loser re-reads the winner's row.
      if (!isUniqueViolation(err)) throw err;
      consumer = await db.query.consumers.findFirst({ where: eq(consumers.phone, phone) });
      if (!consumer) {
        throw new AppError(500, ErrorCode.InternalError, 'Could not create account');
      }
    }
  }

  // Mirror the middleware's status gate so a suspended consumer can't mint a fresh token.
  if (consumer.status === 'suspended') {
    throw new AppError(401, ErrorCode.ConsumerSuspended, 'Account is suspended');
  }
  if (consumer.status === 'closed') {
    throw new AppError(401, ErrorCode.ConsumerClosed, 'Account is closed');
  }

  const token = signAccessToken(
    { sub: consumer.id, kind: 'consumer' },
    { expiresIn: env.JWT_CONSUMER_ACCESS_EXPIRES_IN },
  );
  return ok({ token, consumer: shapeConsumer(consumer) });
}

function shapeDriver(d: typeof deliveryAgents.$inferSelect) {
  return {
    id: d.id,
    phone: d.phone,
    name: d.name,
    avatarUrl: d.avatarUrl,
    vehicleType: d.vehicleType,
    vehicleNumber: d.vehicleNumber,
    city: d.city,
    status: d.status,
    createdAt: d.createdAt,
    // The app routes an incomplete profile through the profile-setup step.
    profileComplete: !!d.name,
  };
}

/**
 * Driver phone-OTP login (MSG91) — standalone identity, mirrors {@link consumerOtpLogin}.
 * Find-or-create by verified phone, instant-active (no approval gate). The driver widget is
 * its own MSG91 account, so it needs a dedicated authkey (503 if unconfigured), same as the
 * retailer flow. First OTP verify creates the account.
 */
export async function driverOtpLogin(input: { body: z.infer<typeof OtpLoginBody> }) {
  // Which provider account/key verifies a driver token (MSG91: the retailer account unless a
  // dedicated driver key is set) is the provider's concern — see shared/otp.
  const phone = await verifyOtpPhone(input.body.accessToken, {
    audience: 'driver',
    format: 'e164',
    provider: input.body.provider,
  });

  let driver = await db.query.deliveryAgents.findFirst({
    where: eq(deliveryAgents.phone, phone),
  });

  // `isNew` = this verified phone had no account, so the app routes to the signup
  // (profile-completion) flow instead of straight into the app.
  let isNew = false;
  if (!driver) {
    isNew = true;
    const id = newId(IdPrefix.Driver);
    try {
      const inserted = await db
        .insert(deliveryAgents)
        .values({ id, phone, status: 'active' })
        .returning();
      driver = inserted[0]!;
    } catch (err) {
      // Two first-logins racing on the same phone — the loser re-reads the winner's row.
      const code = (err as { code?: string }).code;
      if (code !== '23505') throw err;
      isNew = false;
      driver = await db.query.deliveryAgents.findFirst({ where: eq(deliveryAgents.phone, phone) });
      if (!driver) {
        throw new AppError(500, ErrorCode.InternalError, 'Could not create account');
      }
    }
  }

  // Mirror the middleware's status gate so a suspended/inactive driver can't mint a token.
  if (driver.status === 'suspended') {
    throw new AppError(401, ErrorCode.DriverSuspended, 'Account is suspended');
  }
  if (driver.status === 'inactive') {
    throw new AppError(401, ErrorCode.DriverInactive, 'Account is inactive');
  }

  const token = signAccessToken(
    { sub: driver.id, kind: 'driver' },
    { expiresIn: env.JWT_DRIVER_ACCESS_EXPIRES_IN },
  );
  return ok({ token, driver: shapeDriver(driver), isNew });
}
