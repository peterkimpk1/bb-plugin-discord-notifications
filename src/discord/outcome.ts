/**
 * Every outbound send, an alert or a formatted Discord message, is one row in `notices` and moves
 * through one state machine. Each send is made at most once unless Discord is known not to have
 * received it.
 *
 *   pending ──claim──▶ sending ──▶ sent      Discord confirmed it
 *      ▲                  │──────▶ pending   definitely not delivered; due again at `next_at`
 *      └──────────────────┘──────▶ failed    Discord refused it, or it ran out of attempts
 *                         │──────▶ unknown   it may have been delivered
 *                         └──────▶ skipped   not needed when its turn came: nothing was sent
 *
 * `sending` is written before the request leaves. `unknown` is the answer whenever delivery cannot
 * be ruled out: a lost response, a 5xx, a stop or a crash while the request was out. An `unknown`
 * row is never sent again and never counted as failed; only a late confirmation moves it, to `sent`.
 */
export type SendOutcome =
  | { kind: 'sent' }
  /** Definitely not delivered. `held` means no request was made, so the attempt is not counted. */
  | { kind: 'not-sent'; retryMs: number; error: string; held?: boolean }
  /** Discord gave a definite refusal; trying again cannot help. */
  | { kind: 'rejected'; error: string }
  | { kind: 'unknown'; error: string }
  /**
   * Not needed when its turn came, so no request was made: the other form of the message suits the
   * channel as it is now, or the reaction for another outcome of its reply is the one that goes.
   */
  | { kind: 'skipped'; reason: string };

export type NoticeStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'unknown' | 'skipped';

/** A send whose own result says whether Discord may have received it. */
export interface SendResult { ok: boolean; retryMs?: number | null; error?: string; ambiguous?: boolean; held?: boolean }

/**
 * Reads a send result as an outcome. `repeatable` is true when sending the same request again cannot
 * deliver it twice (an edit, or starting a thread that can exist only once); only then is an
 * ambiguous result retried.
 */
export function outcomeOf(result: SendResult, repeatable = false): SendOutcome {
  if (result.ok) return { kind: 'sent' };
  const error = result.error ?? 'The send failed';
  if (result.ambiguous) return repeatable ? { kind: 'not-sent', retryMs: result.retryMs ?? 15_000, error } : { kind: 'unknown', error };
  if (result.retryMs != null) return { kind: 'not-sent', retryMs: result.retryMs, error, ...(result.held ? { held: true } : {}) };
  return { kind: 'rejected', error };
}

export const MAX_ATTEMPTS = 5;
export const INTERRUPTED = 'The plugin stopped while this was being sent. Discord may have received it, so it is not sent again';
