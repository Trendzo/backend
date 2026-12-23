/**
 * Every admin-editable retailer-account / store setting, declared once (see registry.ts).
 * Readers import the group they need and call `readSettings(GROUP)`.
 */
import { KYC_DOC_OPTIONS } from '@/shared/kyc/doc-kinds.js';
import { VERIFICATION_FIELD_OPTIONS } from '@/shared/kyc/fields.js';
import { choice, int, multi, toggle } from './registry.js';

// ----------------------------------------------------------- signup & trial
const SIGNUP = (section: string, label: string, help?: string) =>
  ({ group: 'signup', section, label, ...(help ? { help } : {}) }) as const;

export const SIGNUP_SETTINGS = {
  guestEnabled: toggle(
    'guest_mode_enabled',
    SIGNUP('Entry', 'Allow guest trial', 'Let visitors build draft products before signing up.'),
    true,
  ),
  signupEnabled: toggle(
    'signup_enabled',
    SIGNUP('Entry', 'Allow new signups', 'Turn off to pause all new retailer registrations.'),
    true,
  ),
  mintsPerIpPerDay: int(
    'guest_mints_per_ip_per_day',
    SIGNUP('Entry', 'New guest workspaces per network per day'),
    10,
  ),
  guestRetentionDays: int(
    'guest_retention_days',
    { ...SIGNUP('Entry', 'Days an unused guest workspace is kept'), min: 1, max: 365 },
    30,
  ),
  dailyMockupBudget: int(
    'pre_verification_daily_mockup_budget',
    SIGNUP('Platform AI budget', 'AI photo runs per day (all unverified stores)', 'Caps what trials can cost in total.'),
    300,
  ),
  dailyChatTurnBudget: int(
    'pre_verification_daily_chat_turn_budget',
    SIGNUP('Platform AI budget', 'AI chat turns per day (all unverified stores)'),
    3000,
  ),
} as const;

/** Per-tier allowances. Verified stores have none. Counters are lifetime and per store. */
const tierLimits = (tier: 'guest' | 'unverified', defaults: [number, number, number, number, number]) => {
  const section = tier === 'guest' ? 'Guest allowance (no account)' : 'Unverified allowance (signed up, not yet approved)';
  const [products, mockups, chat, voice, uploads] = defaults;
  const s = (label: string) => ({ group: 'signup' as const, section, label });
  return {
    maxProducts: int(`${tier}_max_products`, { ...s('Draft products'), min: 1, max: 500 }, products),
    maxMockupRuns: int(`${tier}_max_mockup_runs`, s('AI photo runs'), mockups),
    maxChatTurns: int(`${tier}_max_chat_turns`, s('AI chat turns'), chat),
    maxVoiceNotes: int(`${tier}_max_voice_notes`, s('Voice notes'), voice),
    maxUploads: int(`${tier}_max_uploads`, s('Photo uploads'), uploads),
  };
};

export const TIER_LIMIT_SETTINGS = {
  guest: tierLimits('guest', [5, 5, 60, 20, 100]),
  unverified: tierLimits('unverified', [25, 30, 300, 100, 500]),
} as const;

// -------------------------------------------------------------- verification
const VERIFICATION = (section: string, label: string, help?: string) =>
  ({ group: 'verification', section, label, ...(help ? { help } : {}) }) as const;

export const VERIFICATION_SETTINGS = {
  requiredFields: multi(
    'kyc_required_fields',
    VERIFICATION('What a retailer must provide', 'Required details'),
    VERIFICATION_FIELD_OPTIONS,
    ['registered_name', 'owner_name', 'email', 'gstin', 'pan', 'address', 'bank'],
    // Tax invoices need the seller's GSTIN and address, so a store cannot be verified without them.
    ['gstin', 'address'],
  ),
  requiredDocs: multi(
    'kyc_required_docs',
    VERIFICATION('What a retailer must provide', 'Required documents'),
    KYC_DOC_OPTIONS,
    ['gstin_certificate', 'pan_card', 'address_proof', 'cancelled_cheque'],
  ),
  optionalDocs: multi(
    'kyc_optional_docs',
    VERIFICATION('What a retailer must provide', 'Optional documents'),
    KYC_DOC_OPTIONS,
    ['shop_act_license', 'storefront_photo'],
  ),
  autoApprove: choice(
    'kyc_auto_approve',
    VERIFICATION(
      'Review',
      'Approval mode',
      'Automatic approves a submission as soon as every required item is present. There is no external GST or bank check, so use it only if you accept that.',
    ),
    [
      { value: 'manual', label: 'An admin reviews every submission' },
      { value: 'when_complete', label: 'Approve automatically when complete' },
    ] as const,
    'manual',
  ),
  dueDays: int(
    'kyc_due_days',
    { ...VERIFICATION('Renewal', 'Days to submit a renewal'), min: 1, max: 365 },
    14,
  ),
  graceDays: int(
    'kyc_grace_period_days',
    { ...VERIFICATION('Renewal', 'Grace days before an overdue store is paused'), min: 0, max: 365 },
    30,
  ),
  cadenceDays: int(
    'kyc_reverification_cadence_days',
    { ...VERIFICATION('Renewal', 'Days between renewals'), min: 30, max: 1825 },
    365,
  ),
} as const;

// ------------------------------------------------------------ store defaults
const STORE = (section: string, label: string, help?: string) =>
  ({ group: 'store_defaults', section, label, ...(help ? { help } : {}) }) as const;

/** Applied to every new store at creation (a per-retailer override stays possible afterwards). */
export const STORE_DEFAULT_SETTINGS = {
  platformFeeBp: int(
    'default_platform_fee_bp',
    { ...STORE('Commercials', 'Platform fee (basis points)', '1000 = 10%'), max: 5000, input: 'bp' },
    1000,
  ),
  payoutCadenceDays: int(
    'default_payout_cadence_days',
    { ...STORE('Commercials', 'Payout cadence (days)'), min: 1, max: 90 },
    15,
  ),
  handlingFeePaise: int(
    'default_handling_fee_paise',
    { ...STORE('Commercials', 'Handling fee (paise)'), input: 'paise' },
    0,
  ),
  convenienceFeePaise: int(
    'default_convenience_fee_paise',
    { ...STORE('Commercials', 'Convenience fee (paise)'), input: 'paise' },
    0,
  ),
  lowStockThreshold: int(
    'default_low_stock_threshold',
    { ...STORE('Operations', 'Low-stock threshold'), min: 0, max: 1000 },
    5,
  ),
  autoAcceptOrders: toggle('default_auto_accept_orders', STORE('Operations', 'Auto-accept orders'), false),
  posBillingEnabled: toggle(
    'default_pos_billing_enabled',
    STORE('Operations', 'Counter billing (POS) on by default'),
    false,
  ),
} as const;

// ------------------------------------------------------------------ accounts
const ACCOUNT = (section: string, label: string, help?: string) =>
  ({ group: 'accounts', section, label, ...(help ? { help } : {}) }) as const;

export const ACCOUNT_SETTINGS = {
  maxStaffPerStore: int(
    'max_staff_per_store',
    ACCOUNT('Team', 'Maximum staff accounts per store', '0 = unlimited'),
    0,
  ),
  unverifiedCanManageStaff: toggle(
    'unverified_can_manage_staff',
    ACCOUNT('Team', 'Unverified stores can add staff'),
    false,
  ),
  sessionIdleDays: int(
    'device_session_idle_days',
    { ...ACCOUNT('Sessions', 'Days a phone stays signed in without use'), min: 1, max: 365 },
    60,
  ),
} as const;
