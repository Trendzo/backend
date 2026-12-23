-- Version 2 of the Retailer Terms: ClosetX generates the tax documents in the retailer's name, so the retailer
-- must have accepted that she is their issuer. The published terms row is the one served; this publishes a new
-- version of it with the clause added, which makes every store accept again before it goes live or publishes.
-- Nothing happens on a database with no published terms (the built-in terms already carry the clause), and a
-- second run finds the clause already there.
INSERT INTO "retailer_terms" ("id", "kind", "label", "short_text", "created_by_admin_id")
SELECT
  'tver_' || replace(gen_random_uuid()::text, '-', ''),
  'terms',
  'Version ' || ((SELECT count(*) FROM "retailer_terms" WHERE "kind" = 'terms') + 1),
  CASE
    WHEN position(E'\n\nBy accepting' in t."short_text") > 0
      THEN replace(t."short_text", E'\n\nBy accepting', E'\n8. Tax documents. ClosetX prepares the tax invoices and credit notes for your sales as your tool, in your name and under your GSTIN, from the facts of each order; you are the issuer and stay responsible for them and for your own GST returns. Documents are numbered in one series per type per financial year and are never edited once issued: a correction is a credit note and a new document. Online orders are supplies made through an e-commerce operator, which collects tax at source (TCS) on them. Where ClosetX funds a coupon, your invoice shows the full value of the supply and ClosetX reimburses the discount. Stores registered under the composition scheme sell at the counter only.\n\nBy accepting')
    ELSE t."short_text" || E'\n\n8. Tax documents. ClosetX prepares the tax invoices and credit notes for your sales as your tool, in your name and under your GSTIN, from the facts of each order; you are the issuer and stay responsible for them and for your own GST returns. Documents are numbered in one series per type per financial year and are never edited once issued: a correction is a credit note and a new document. Online orders are supplies made through an e-commerce operator, which collects tax at source (TCS) on them. Where ClosetX funds a coupon, your invoice shows the full value of the supply and ClosetX reimburses the discount. Stores registered under the composition scheme sell at the counter only.'
  END,
  'system'
FROM (SELECT "short_text" FROM "retailer_terms" WHERE "kind" = 'terms' ORDER BY "created_at" DESC, "id" DESC LIMIT 1) t
WHERE t."short_text" NOT LIKE '%8. Tax documents.%';
