/**
 * The other proof a screenshot may carry (NM-3461, FV-18): a `visual-render` attestation in the
 * run's public verification receipt, as npi-manager's `publicVerificationReceipt` writes it
 * (`scripts/dev/lib/verification-receipt.mjs`) and a run attaches to its task. The attestation names
 * the screenshot by its SHA-256 (`artifactSha256`).
 *
 * Nothing in it is taken on trust. The receipt's own digest and each attestation's must recompute
 * over npi-manager's canonical JSON, the receipt must be satisfied with `visual-render` among the
 * requirements it satisfied, and the attestation must be one for `visual-render`. A receipt that
 * fails any of that vouches for nothing.
 */
import { sha256Hex } from './provenance.ts';

const KIND = 'npi-manager-verification-receipt';
const CANONICALIZATION = 'recursive-key-sort-indented-json-with-trailing-newline';
const QUALIFYING = new Set(['satisfied', 'satisfied-with-exception']);
const SHA256_RE = /^[a-f0-9]{64}$/;
/** Fields the receipt adds to a recorded attestation; its digest covers the attestation without them. */
const ADDED = new Set(['evidenceClass', 'recordedAt', 'attestationSha256']);

type Loose = Record<string, unknown>;
const isObject = (value: unknown): value is Loose => !!value && typeof value === 'object' && !Array.isArray(value);

/** npi-manager's canonical JSON for receipts: keys sorted at every depth, indented two spaces, a trailing newline. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical((value as Loose)[key])]));
  return value;
}
const digestOf = (value: unknown) => sha256Hex(`${JSON.stringify(canonical(value), null, 2)}\n`);

/** Whether `value` is a public verification receipt, by its kind alone. Whether it is valid is `visualRenderArtifacts`'s to say. */
export const isReceipt = (value: unknown) => isObject(value) && value.kind === KIND;

/** The SHA-256 of every artifact a verified `visual-render` attestation in `receipt` names; none for a receipt that does not verify. */
export function visualRenderArtifacts(receipt: unknown): string[] {
  if (!isObject(receipt) || receipt.kind !== KIND || (receipt.version !== 3 && receipt.version !== 4)) return [];
  if (receipt.digestAlgorithm !== 'sha256' || receipt.digestCanonicalization !== CANONICALIZATION) return [];
  const { publicReceiptSha256, ...unsigned } = receipt;
  if (typeof publicReceiptSha256 !== 'string' || digestOf(unsigned) !== publicReceiptSha256) return [];
  if (!QUALIFYING.has(String(receipt.status))) return [];
  const requirements = isObject(receipt.requirements) ? receipt.requirements : {};
  if (!Array.isArray(requirements.satisfied) || !requirements.satisfied.includes('visual-render')) return [];
  if (!Array.isArray(receipt.attestations)) return [];
  return receipt.attestations.flatMap(entry => {
    if (!isObject(entry) || entry.evidenceClass !== 'visual-render' || entry.requirement !== 'visual-render') return [];
    const attestation = Object.fromEntries(Object.entries(entry).filter(([key]) => !ADDED.has(key)));
    if (digestOf(attestation) !== entry.attestationSha256) return [];
    return typeof entry.artifactSha256 === 'string' && SHA256_RE.test(entry.artifactSha256) ? [entry.artifactSha256] : [];
  });
}
