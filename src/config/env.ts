import 'dotenv/config';
import { z } from 'zod';

/** Optional secret that also treats '' as unset (lets tests blank a .env value). */
const optionalSecret = (min: number) =>
  z.preprocess((v) => (v === '' ? undefined : v), z.string().min(min).optional());

/**
 * Validates env vars at startup. The app crashes immediately if anything is missing or malformed
 * — this is intentional and matches the api-validation skill's "parse, don't validate" stance.
 */
const EnvSchema = z
  .object({
    // Unset means production: the safe reading when nobody said this is a dev machine. Dev
    // sets NODE_ENV=development in .env; the container image sets production explicitly.
    NODE_ENV: z.enum(['development', 'test', 'production']).default('production'),
    PORT: z.coerce.number().int().positive().default(3000),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

    // Drizzle SQL query logging — kept SEPARATE from LOG_LEVEL so raising the app
    // log level to 'debug' does NOT drag in every SQL statement. Set to 'true'
    // only when you need to inspect raw DB queries.
    DB_QUERY_LOG: z.enum(['true', 'false']).default('false'),

    // Background sweeps + bulk-mockup worker (src/background-jobs.ts). They act on
    // real orders/refunds, so a mirror or standby on a copy of prod data sets 'false'.
    BACKGROUND_JOBS_ENABLED: z.enum(['true', 'false']).default('true'),

    // Retailer "create with AI photos": 'true' skips studio-mockup generation and only reads the
    // retailer's own photos for the product details (no image-generation spend). Server-decided;
    // the app asks GET /retailer/ai-catalog-beta/config and follows it. Set it on dev/staging.
    RETAILER_SKIP_MOCKUP_GENERATION: z.enum(['true', 'false']).default('false'),

    DATABASE_URL: z.string().url(),

    JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET must be at least 32 chars'),
    JWT_REFRESH_SECRET: z.string().min(32, 'JWT_REFRESH_SECRET must be at least 32 chars'),
    JWT_ACCESS_EXPIRES_IN: z.string().default('15m'),
    JWT_REFRESH_EXPIRES_IN: z.string().default('30d'),
    // Consumer sessions are long-lived — phone-OTP re-login is high-friction, and there
    // is no refresh-token flow for MVP (matching the admin/retailer stance).
    JWT_CONSUMER_ACCESS_EXPIRES_IN: z.string().default('30d'),
    // Drivers are a standalone identity with the same long-lived, no-refresh stance.
    JWT_DRIVER_ACCESS_EXPIRES_IN: z.string().default('30d'),

    // MSG91 — server-side verification of OTP-widget access tokens. Optional at boot
    // so dev environments without SMS work, but the OTP login endpoints will 503 until
    // set (same pattern as Cloudinary below). Consumer and retailer widgets live under
    // SEPARATE MSG91 accounts, so each has its own account authkey — a token issued by
    // one account only verifies against that account's authkey.
    // optionalSecret: a blank value means "unset" instead of failing min(10) and killing boot.
    MSG91_AUTH_KEY: optionalSecret(10), // consumer widget's account
    MSG91_RETAILER_AUTH_KEY: optionalSecret(10), // retailer widget's account
    MSG91_DRIVER_AUTH_KEY: optionalSecret(10), // driver widget's account

    // ---- OTP provider (shared/otp) ----
    // Which provider's tokens the backend verifies, and which one clients are told to use
    // (GET /auth/otp-config). 'fake' is for tests only and is refused in production.
    OTP_PROVIDER: z.enum(['msg91', 'slide', 'fake']).default('msg91'),
    // While another provider is active, still verify MSG91 widget tokens from app builds
    // that predate the switch (they cannot change provider without an update). Set 'false'
    // once those builds are retired.
    OTP_ACCEPT_LEGACY_MSG91: z.enum(['true', 'false']).default('true'),
    // Slide (Synquic) OTP. The API key is a SECRET (server-side verify-token only). The
    // client token and the widget ids are PUBLIC: the clients use them to send/verify OTPs and
    // get them from GET /auth/otp-config. There are two widgets (different settings and
    // analytics): one for the mobile apps, one for the web portal + sales CRM; both are
    // accepted at verify time.
    SLIDE_API_BASE_URL: z.string().url().default('https://slide.synquic.com/api'),
    SLIDE_API_KEY: optionalSecret(10),
    SLIDE_APP_WIDGET_ID: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(8).optional()),
    SLIDE_WEB_WIDGET_ID: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(8).optional()),
    SLIDE_CLIENT_TOKEN: optionalSecret(8),
    // Used when Slide's widget-config cannot be read (see shared/otp/config.ts).
    SLIDE_OTP_LENGTH: z.coerce.number().int().min(4).max(8).default(4),
    SLIDE_RESEND_SECONDS: z.coerce.number().int().min(10).max(300).default(30),

    // Firebase service-account JSON (as a string) for sending driver push via FCM. Optional —
    // if unset (and GOOGLE_APPLICATION_CREDENTIALS also unset), push is disabled and drivers
    // fall back to long-poll. This is the SERVER key, not the client google-services.json.
    FIREBASE_SERVICE_ACCOUNT: z.string().optional(),

    // Razorpay — real payment gateway. Optional here so dev, test and scripts import this
    // file without keys, but PRODUCTION REFUSES TO START without all three
    // (config/production-readiness.ts). Setting the pair activates the two-phase checkout
    // (server creates a Razorpay Order, the app runs Checkout, the server verifies the
    // signature / consumes the webhook). The webhook secret is separate — set it after
    // registering the webhook in the dashboard; unset outside production = signature
    // verification is skipped.
    RAZORPAY_KEY_ID: optionalSecret(8),
    RAZORPAY_KEY_SECRET: optionalSecret(8),
    RAZORPAY_WEBHOOK_SECRET: optionalSecret(8),

    // Public legal/support pages used by App Store Connect and Google Play. One
    // brand name covers every app (shopping, retailer, delivery partner) — the
    // privacy policy is shared, so this must NOT name a single app.
    PUBLIC_APP_NAME: z.string().min(1).default('Trendzo'),
    PUBLIC_COMPANY_NAME: z.string().min(1).default('Trendzo'),
    PUBLIC_SUPPORT_EMAIL: z.string().email().default('trendzodevelopment@gmail.com'),
    PUBLIC_SUPPORT_PHONE: z.string().optional(),
    PUBLIC_BUSINESS_ADDRESS: z.string().optional(),
    // Named Grievance Officer, required of Indian intermediaries by the IT Rules.
    // Absent means the privacy page shows the support email route only.
    PUBLIC_GRIEVANCE_OFFICER: z.string().optional(),
    // Free-text opening hours shown in the app's support screen, e.g.
    // "Mon-Sat, 9am - 9pm IST". Optional: absent means the app hides the row
    // rather than inventing one.
    PUBLIC_SUPPORT_HOURS: z.string().optional(),

    // ClosetX's own legal identity: the seller on the commission invoices it issues to retailers.
    // Required in production (config/production-readiness.ts); there is no placeholder to fall back on.
    PLATFORM_LEGAL_NAME: z.string().trim().optional(),
    PLATFORM_GSTIN: z.string().trim().toUpperCase().optional(),
    PLATFORM_ADDRESS: z.string().trim().optional(),
    // Two-digit GST state code (e.g. 27), the same form as retailer_stores.state_code: it decides CGST+SGST vs IGST.
    PLATFORM_STATE_CODE: z.string().trim().toUpperCase().optional(),

    // Cloudinary — the legacy media provider, kept while the S3 migration runs.
    // Optional at boot so dev environments without media work, but uploads 503 until
    // set (when STORAGE_DRIVER=cloudinary).
    CLOUDINARY_CLOUD_NAME: z.string().min(1).optional(),
    CLOUDINARY_API_KEY: z.string().min(1).optional(),
    CLOUDINARY_API_SECRET: z.string().min(1).optional(),

    // Storage driver — the migration switch. 'cloudinary' keeps the legacy provider,
    // 's3' sends every upload to our own bucket, 'memory' is the in-process fake the
    // test suite runs on. Flipping this needs no code change, so a bad rollout is one
    // env var and a restart away from reverted.
    STORAGE_DRIVER: z.enum(['cloudinary', 's3', 'memory']).default('cloudinary'),

    // Bucket + region. Optional at boot so dev environments without AWS still start;
    // uploads 503 until set (same stance as Cloudinary above).
    S3_BUCKET: z.string().min(3).optional(),
    AWS_REGION: z.string().min(1).default('ap-south-1'),

    // Public read hostname — the CloudFront distribution in front of the bucket. The
    // bucket itself blocks all public access, so this is the ONLY way an asset is
    // world-readable, and it is what Google Vertex fetches for AI try-on inputs.
    S3_PUBLIC_BASE_URL: z.string().url().optional(),

    // Static credentials. Leave unset in AWS-hosted environments — the SDK's default
    // provider chain picks up the task/instance role, which beats long-lived keys.
    AWS_ACCESS_KEY_ID: optionalSecret(16),
    AWS_SECRET_ACCESS_KEY: optionalSecret(32),

    // Key namespace so one bucket can serve dev/staging/prod without collision.
    // Empty in production for clean URLs.
    S3_KEY_PREFIX: z.string().default(''),

    // Extra hosts (comma-separated) that count as "our media" for server-side image
    // fetches and theme assets — legacy hosts that still back stored rows. The storage
    // host (S3_PUBLIC_BASE_URL / Cloudinary) is always trusted without listing it here.
    TRUSTED_MEDIA_EXTRA_HOSTS: z.string().optional(),

    // S3-compatible object storage (e.g. MinIO) instead of AWS S3. Leave unset for AWS.
    // MinIO and most self-hosted stores need path-style addressing (<endpoint>/<bucket>/<key>).
    S3_ENDPOINT: z.string().url().optional(),
    S3_FORCE_PATH_STYLE: z.enum(['true', 'false']).default('false'),

    // AI image generation provider switch — selects which backend the AI catalog
    // module calls. Both providers ultimately run Gemini's image model; OpenRouter
    // is the no-billing-card alternative path.
    AI_IMAGE_PROVIDER: z.enum(['gemini', 'openrouter', 'vertex']).default('gemini'),

    // Google Gemini API key (AI Studio). Required when AI_IMAGE_PROVIDER=gemini.
    GEMINI_API_KEY: z.string().min(20).optional(),
    PRODUCT_CHAT_MODEL: z.string().min(1).default('gemini-3.6-flash'),

    // Vertex AI path — same Gemini image model, billed via Google Cloud (used when
    // the AI Studio / OpenRouter free tiers are exhausted). Required when
    // AI_IMAGE_PROVIDER=vertex. Auth via Application Default Credentials: set the
    // standard GOOGLE_APPLICATION_CREDENTIALS to a service-account key JSON with
    // the "Vertex AI User" role on GOOGLE_CLOUD_PROJECT.
    GOOGLE_CLOUD_PROJECT: z.string().min(1).optional(),
    GOOGLE_CLOUD_LOCATION: z.string().default('us-central1'),

    // OpenRouter API key + model. Required when AI_IMAGE_PROVIDER=openrouter.
    // Model defaults to the Gemini image preview which is the most reliable image-output
    // model on OpenRouter today.
    OPENROUTER_API_KEY: z.string().min(20).optional(),
    OPENROUTER_MODEL: z.string().default('google/gemini-2.5-flash-image'),
    OPENROUTER_SITE_URL: z.string().url().optional(),
    OPENROUTER_APP_NAME: z.string().default('ClosetX'),

    // AI product copy (name + short/long description) generated alongside mockups,
    // from the same retailer photos, on the same request. Uses the provider picked by
    // AI_IMAGE_PROVIDER with a TEXT model. 'false' = kill switch (images unaffected).
    AI_PRODUCT_COPY_ENABLED: z.enum(['true', 'false']).default('true'),
    // Alias, not a pinned version: the 2.5 text models already 404 on AI Studio
    // (2026-09). Vertex may need an explicit version here (e.g. gemini-3.5-flash).
    AI_TEXT_MODEL: z.string().default('gemini-flash-latest'),
    OPENROUTER_TEXT_MODEL: z.string().default('google/gemini-2.5-flash'),

    // Seed defaults — only consumed by the seed CLI (`npm run db:seed`).
    ADMIN_SEED_EMAIL: z.string().email().default('admin@trendzo.local'),
    ADMIN_SEED_PASSWORD: z.string().min(4).default('admin1234'),

    // CORS allowlist for production. Comma-separated list of origins that may call the API.
    // Leave unset in dev — when NODE_ENV=development, all origins are allowed.
    // Example for prod: CORS_ORIGIN=https://closetx-frontend.vercel.app,https://admin.closetx.in
    CORS_ORIGIN: z.string().optional(),

    // Shared bearer key for the external MCP endpoint (POST /mcp). Optional: unset ⇒ the
    // endpoint is OPEN (dev/test). When set, third-party MCP clients must send
    // `Authorization: Bearer <key>`. The check is dormant until this is set.
    MCP_API_KEY: optionalSecret(16),

    // ── Field-sales CRM (retailer-crm) ──────────────────────────────────────
    // The CRM keeps a COMPLETELY SEPARATE datastore from the platform's Postgres.
    // Nothing is shared between them except admin identity: admins sign in through
    // the existing Postgres `admin_accounts` and carry a normal `kind: 'admin'`
    // token into the CRM routes. Every CRM record — leads, visits, follow-ups,
    // sales users — lives only in this MongoDB and has no link to the onboarded
    // retailers in Postgres.
    // Optional at boot so the rest of the API runs without Mongo; the /crm routes
    // 503 until it is set.
    CRM_MONGODB_URI: z.string().optional(),
    CRM_MONGODB_DB: z.string().default('trendzo_field_crm'),

    // Reporting timezone for the CRM. A field rep's "today" is a wall-clock day, so daily
    // targets, visit counts and date-range reports all bucket on the local calendar day —
    // NOT on UTC, which would roll over mid-evening in India and split a working day in two.
    // Any IANA zone; the server's own TZ is irrelevant.
    CRM_TIMEZONE: z.string().default('Asia/Kolkata'),

    // Sales-executive sessions are long-lived — phone-OTP re-login is high-friction
    // in the field, matching the driver/consumer stance.
    JWT_CRM_ACCESS_EXPIRES_IN: z.string().default('30d'),

    // Dev/test OTP escape hatch for the sales login. When 'true', the CRM exposes
    // request-otp/verify-otp endpoints that mint a local code instead of going
    // through MSG91 — this is what the Playwright suite drives. MUST stay false in
    // production; the guard in crm/auth refuses to enable it when NODE_ENV=production.
    CRM_DEV_OTP: z.enum(['true', 'false']).default('false'),

    // Seed defaults for the CRM sales users (`npm run crm:seed`).
    CRM_SEED_ADMIN_PHONE: z.string().default('9000000001'),
    CRM_SEED_EXEC_PHONE: z.string().default('9000000011'),
  })
  .superRefine((v, ctx) => {
    if (v.OTP_PROVIDER === 'fake' && v.NODE_ENV === 'production') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['OTP_PROVIDER'],
        message: "OTP_PROVIDER='fake' is for tests and cannot run in production",
      });
    }
    if (v.OTP_PROVIDER === 'slide') {
      for (const key of [
        'SLIDE_API_KEY',
        'SLIDE_APP_WIDGET_ID',
        'SLIDE_WEB_WIDGET_ID',
        'SLIDE_CLIENT_TOKEN',
      ] as const) {
        if (!v[key]) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: `${key} is required when OTP_PROVIDER=slide`,
          });
        }
      }
    }
  });

const parsed = EnvSchema.safeParse(process.env);
if (!parsed.success) {
  // eslint-disable-next-line no-console
  console.error('Invalid environment configuration:');
  // eslint-disable-next-line no-console
  console.error(parsed.error.format());
  process.exit(1);
}

export const env = parsed.data;
export type Env = typeof env;
