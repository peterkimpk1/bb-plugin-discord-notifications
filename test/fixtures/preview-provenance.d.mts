/** Types for the parts of npi-manager's `preview-provenance.mjs`, vendored beside this file, that the tests use. */
export const PROVENANCE_SCHEMA: string;
export const PROVENANCE_VERSION: number;
export const MEDIA_KINDS: readonly string[];
export const CLIP_UPLOAD_LIMIT_BYTES: number;
export const CLIP_MAX_DURATION_MS: number;
export function provenanceDigest(record: unknown): string;
export function verifyPreviewProvenance(record: unknown, options: Record<string, unknown>): { ok: boolean; reasons: string[] };
