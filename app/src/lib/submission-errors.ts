// Friendly toasts for known Postgres constraint errors on the submission
// paths (/submit, /suggest-edit).
//
// The submit form gates everything through validateNewSubmission /
// validateEditSubmission, so a constraint error reaching the DB means the
// client and DB guards disagree (see #267) or state changed under the user
// (park deleted, cap filled elsewhere). Either way the raw Postgres message —
// "new row for relation "coaster_submissions" violates check constraint …" —
// is not actionable. This maps the constraints we anticipate to short,
// human messages; unknown errors fall through (null) and the caller keeps
// its current raw-error behavior.
//
// Sentry still captures the raw error (App.tsx mutationCache.onError), so
// observability is unaffected — this is purely presentation.

type PgErrorShape = { code?: string; message?: string }

// Subset anticipated for coaster_submissions today; extend as new
// constraints appear (keep each message user-actionable or an explicit
// "contact us" escape hatch).
const MESSAGES = {
  payloadCheck:
    'Something in the submission data was rejected. Double-check the fields and try again — if it keeps failing, let us know via the feedback button.',
  noteCheck: 'The note must be 1–2000 characters.',
  rls: 'Submission blocked — refresh the page and try again. If it persists, the pending limit may be full or your session expired.',
  fkPark: 'That park no longer exists — pick it from the list again.',
  fkCoaster: 'That coaster no longer exists.',
  fk: 'Something this submission points to was removed — refresh the page and try again.',
} as const

export function friendlySubmissionError(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null
  const { code, message } = error as PgErrorShape
  if (typeof message !== 'string') return null

  if (code === '23514') {
    if (message.includes('coaster_submissions_payload_check')) return MESSAGES.payloadCheck
    if (message.includes('coaster_submissions_note_check')) return MESSAGES.noteCheck
    return null
  }
  if (code === '42501' && message.includes('coaster_submissions')) return MESSAGES.rls
  if (code === '23503' && message.includes('coaster_submissions')) {
    if (message.includes('park_id')) return MESSAGES.fkPark
    if (message.includes('coaster_id')) return MESSAGES.fkCoaster
    return MESSAGES.fk
  }
  return null
}
