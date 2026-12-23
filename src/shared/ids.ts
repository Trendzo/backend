import { randomUUID } from 'node:crypto';

/**
 * Prefixed, URL-safe identifier. Format: `{prefix}_{32-hex}` (uses crypto.randomUUID without
 * dashes). Prefixes are short lowercase tags so IDs are debuggable in logs.
 */
export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '')}`;
}

export const IdPrefix = {
  Admin: 'adm',
  Retailer: 'ret',
  DeviceSession: 'dvs',
  Consumer: 'cns',
  Driver: 'drv',
  DriverEarning: 'dern',
  DriverCashLedger: 'dcl',
  DriverCashDeposit: 'dcd',
  DriverOfferRejection: 'dor',
  ReversePickup: 'rpk',
  ReversePickupRejection: 'rpr',
  Store: 'str',
  FinanceAttachment: 'fat',
  Supplier: 'sup',
  PurchaseBill: 'pbl',
  PurchaseBillLine: 'pbli',
  PurchaseReturn: 'prt',
  PurchaseReturnLine: 'prtl',
  DrawerMovement: 'drm',
  SupplierPayment: 'spy',
  BankAccount: 'bnk',
  Listing: 'lst',
  Variant: 'var',
  VariantGroup: 'vgrp',
  SizeScale: 'ssc',
  Brand: 'brd',
  Category: 'cat',
  Media: 'med',
  Collection: 'col',
  Promotion: 'prm',
  VoucherCode: 'vch',
  TargetedDrop: 'tdr',
  PromotionGrant: 'pgr',
  ConsumerFlag: 'cfg',
  WalletTx: 'wtx',
  LoyaltyTx: 'lty',
  LoyaltyAccount: 'lac',
  ClubbingRule: 'clb',
  // Orders
  Order: 'ord',
  OrderGroup: 'og',
  OrderItem: 'oi',
  OrderTransition: 'ot',
  Payment: 'pay',
  DeliveryAttempt: 'da',
  Address: 'addr',
  // Returns + held + refunds
  Return: 'rtn',
  HeldItem: 'hld',
  Refund: 'rfd',
  RefundLine: 'rfl',
  RefundDisbursement: 'rdb',
  RefundCashHandover: 'rch',
  // §15 Payment Capture
  PaymentSettlement: 'pst',
  PaymentSettlementEntry: 'pse',
  PaymentReconDiscrepancy: 'prd',
  GatewayCaptureOrphan: 'gco',
  // Disputes
  Dispute: 'dsp',
  // §19 Customer Issues
  Issue: 'iss',
  IssueMessage: 'ism',
  IssueTransition: 'ist',
  GiftCard: 'gc',
  ApplicationDoc: 'adoc',
  // Inventory
  InventoryAdjustment: 'iadj',
  // KYC
  KycReverification: 'kyc',
  KycDocument: 'kycd',
  // §20 Consumer Management
  ConsumerBan: 'bban',
  CommunityPost: 'cpst',
  Moodboard: 'mbd',
  MoodboardItem: 'mbi',
  Referral: 'rfr',
  Cart: 'crt',
  ProductReview: 'rev',
  ModerationReport: 'mrp',
  ModerationAction: 'mac',
  AccountDeletionRequest: 'adr',
  WalletPayout: 'wpo',
  // §21 Analytics events
  ListingView: 'lvw',
  CartEvent: 'cev',
  // §22 Notifications extras
  PushSubscription: 'psub',
  DeviceToken: 'dtok',
  PushAttempt: 'patt',
  Banner: 'bnr',
  BannerDismissal: 'bdm',
  EmailOutbox: 'eml',
  // Offline POS (counter sales)
  PosSale: 'pos',
  PosSaleItem: 'posi',
  PosPayment: 'posp',
  PosCustomer: 'posc',
  PosReturnLine: 'posrl',
  PosDaySession: 'posds',
  // Retailer T&C acceptance (legal record) + admin-published versions
  TermsAcceptance: 'term',
  TermsVersion: 'tver',
  // Per-app privacy policy pages (admin-editable)
  LegalPage: 'lgpg',
  // Reels + social interactions (likes / saves / comments on reels and posts)
  Reel: 'reel',
  ReelComment: 'rcmt',
  ReelLike: 'rlk',
  ReelSave: 'rsv',
  PostLike: 'plk',
  PostComment: 'pcmt',
  PostSave: 'psv',
  // Spin & Win
  SpinWheel: 'swh',
  SpinSegment: 'sseg',
  SpinPlay: 'splay',
  // Home CMS (merchandising content for the consumer app's home + section pages)
  CmsSection: 'cmss',
  CmsItem: 'cmsi',
  CmsPublication: 'cmsp',
  // Festival themes (server-driven theming: remote tokens/chrome/decor/copy)
  CmsTheme: 'cmst',
  CmsThemePublication: 'cmstp',
  // Website Contact / Store-partner submissions
  WebsiteInquiry: 'inq',
  // Finance foundations: transactional outbox + maker-checker approvals
  MoneyJob: 'mjb',
  MoneyApproval: 'mapr',
} as const;
