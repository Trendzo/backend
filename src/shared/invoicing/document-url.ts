import { getSignedReadUrl } from '@/shared/storage/index.js';

/** A signed link is valid for a few minutes: long enough to open or download, too short to share. */
const SIGNED_LINK_TTL_SEC = 15 * 60;

/**
 * Where to read a stored invoice / credit-note PDF from.
 *
 * New documents are PRIVATE objects under `documents/{legalEntityId}/{documentId}.pdf` and are
 * only reachable through a short-lived signed URL (`pdfKey`). Documents written before that were
 * public objects named after the human invoice number; their `pdfUrl` is returned as-is until
 * they are re-rendered.
 */
export async function documentPdfUrl(row: {
  pdfKey: string | null;
  pdfUrl: string | null;
}): Promise<string | null> {
  if (row.pdfKey) return getSignedReadUrl(row.pdfKey, SIGNED_LINK_TTL_SEC);
  return row.pdfUrl;
}

/** Folder + key stem for a document's PDF: unique per legal entity and per document. */
export function documentPdfLocation(legalEntityId: string, documentId: string) {
  return { folder: `documents/${legalEntityId}`, publicId: documentId };
}
