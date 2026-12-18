/**
 * The payout account name ("Account holder name" / "Recipient name" on the
 * Withdraw screen), checked before it is sent as `destination.accountName`.
 *
 * YellowCard refuses some names with: "destination accountName must match the
 * required pattern: alphanumeric start and end, 2–50 characters, no consecutive
 * spaces, dots, or hyphens". Their full pattern is not documented and could not
 * be tested, so this is deliberately ONLY the part of that sentence that is
 * certain. It must never block a name YellowCard might accept: apostrophes,
 * accents, "J. Smith", commas and the like all pass here, and YellowCard (via
 * the worker's 422 `payment_details_invalid`) remains the final judge.
 *
 * Consecutive spaces are not an error here: normalising collapses them before
 * the check, and the normalised value is what is sent.
 *
 * The same rule lives in the yellowcard-worker repo at `src/lib/account-name.ts`
 * (its 400 `invalid_account_name`). The two must change together.
 *
 * Browser floor (CLAUDE.md: Chrome 85, Safari 14.1, Firefox 79) supports
 * Unicode property escapes (`\p{…}` with the `u` flag) and
 * `String.prototype.normalize`.
 */

const MIN_LENGTH = 2;
const MAX_LENGTH = 50;
/** ONE character (code point) that is a letter or a digit, any script. Applied to the first and
 *  last character on their own, not as an end-anchored class over the whole name: some V8
 *  versions (seen in workerd 1.20260710) never match a last character outside the BMP that way. */
const LETTER_OR_DIGIT = /^[\p{L}\p{N}]$/u;

/** Whitespace and Unicode-form only: never changes which letters the user typed. */
export function normalizeAccountName(raw: string): string {
  return raw.normalize('NFC').replace(/\s+/g, ' ').trim();
}

export type AccountNameProblem = 'too_short' | 'too_long' | 'edge' | 'repeated';

/** First problem with an ALREADY NORMALISED name, or null. */
export function accountNameProblem(normalized: string): AccountNameProblem | null {
  // Code points, not UTF-16 units: an emoji or astral letter counts once.
  const chars = Array.from(normalized);
  if (chars.length < MIN_LENGTH) return 'too_short';
  if (chars.length > MAX_LENGTH) return 'too_long';
  if (!LETTER_OR_DIGIT.test(chars[0]) || !LETTER_OR_DIGIT.test(chars[chars.length - 1])) return 'edge';
  if (normalized.includes('..') || normalized.includes('--')) return 'repeated';
  return null;
}

export function isValidAccountName(normalized: string): boolean {
  return accountNameProblem(normalized) === null;
}

const PROBLEM_COPY: Record<AccountNameProblem, string> = {
  too_short: 'Enter the name on the account',
  too_long: 'Use 50 characters or fewer',
  edge: 'Start and end with a letter or number',
  repeated: 'Don’t use two dots or two hyphens in a row',
};

/** Inline message for the form; null when valid. */
export function accountNameError(normalized: string): string | null {
  const problem = accountNameProblem(normalized);
  return problem ? PROBLEM_COPY[problem] : null;
}
