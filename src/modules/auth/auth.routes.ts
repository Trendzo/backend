import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { ok } from '@/shared/http/envelope.js';
import { rateLimit } from '@/shared/http/rate-limit.js';
import * as ctrl from './auth.controller.js';
import * as guest from '@/modules/retailer/guest/guest.controller.js';
import { OtpLoginBody } from '@/shared/otp/body.js';
import { getOtpConfig } from '@/shared/otp/config.js';
import { OtpConfigQuery } from '@/shared/otp/body.js';
import { LoginBody, SignupBody } from './auth.validators.js';

// Password endpoints can be guessed at; OTP logins verify a provider token, but each one calls the
// provider, which costs money and can be used to probe numbers — so both are bounded per address.
// (OTP is looser: many phones can share one carrier-grade NAT address.)
const passwordLimit = rateLimit({ name: 'auth.password', max: 20, windowMs: 60_000, by: 'ip' });
const otpLimit = rateLimit({ name: 'auth.otp', max: 60, windowMs: 60_000, by: 'ip' });

const authRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post('/admin/login', { preHandler: passwordLimit, schema: { body: LoginBody } }, async (req) =>
    ctrl.adminLogin({ body: req.body }),
  );

  /**
   * Which OTP provider clients must use and how (length, resend, Slide's public widget
   * id + client token). `?client=web` for the web portal (its own Slide widget); the mobile
   * apps omit it. Public by design; never carries a server secret.
   */
  app.get('/otp-config', { schema: { querystring: OtpConfigQuery } }, async (req) =>
    ok(await getOtpConfig(req.query.client)),
  );

  // Phone-OTP logins. `/otp/login` is the provider-neutral path; `/otp/msg91` is kept
  // because shipped app builds only know that one (they send untagged MSG91 tokens).
  for (const path of ['/consumer/otp/login', '/consumer/otp/msg91']) {
    app.post(path, { preHandler: otpLimit, schema: { body: OtpLoginBody } }, async (req) =>
      ctrl.consumerOtpLogin({ body: req.body }),
    );
  }

  app.post('/retailer/signup', { preHandler: passwordLimit, schema: { body: SignupBody } }, async (req) =>
    ctrl.retailerSignup({ body: req.body }),
  );

  app.post('/retailer/login', { preHandler: passwordLimit, schema: { body: LoginBody } }, async (req) =>
    ctrl.retailerLogin({ body: req.body }),
  );

  for (const path of ['/retailer/otp/login', '/retailer/otp/msg91']) {
    app.post(path, { preHandler: otpLimit, schema: { body: OtpLoginBody } }, async (req) =>
      ctrl.retailerOtpLogin({ body: req.body }),
    );
  }

  // Guest mode (retailer app try-before-signup). Public: the device credential is the proof.
  app.get('/retailer/guest/config', async () => guest.publicConfig());
  app.post('/retailer/guest', async (req) => guest.mint({ ip: req.ip }));
  app.post('/retailer/guest/session', { schema: { body: guest.GuestCredentialBody } }, async (req) =>
    guest.refresh({ body: req.body }),
  );

  app.post('/retailer/onboarding-session', { preHandler: otpLimit, schema: { body: OtpLoginBody } }, async (req) =>
    ctrl.retailerOnboardingSession({ body: req.body }),
  );

  for (const path of ['/driver/otp/login', '/driver/otp/msg91']) {
    app.post(path, { preHandler: otpLimit, schema: { body: OtpLoginBody } }, async (req) =>
      ctrl.driverOtpLogin({ body: req.body }),
    );
  }
};

export default authRoutes;
