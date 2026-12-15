import { describe, expect, it } from 'vitest'
import { friendlySubmissionError } from './submission-errors'

const pgError = (code: string, message: string) => ({ code, message })

describe('friendlySubmissionError', () => {
  it('maps the payload CHECK violation to an actionable message', () => {
    // The literal shape PostgREST returns for 23514 (#267).
    expect(
      friendlySubmissionError(
        pgError(
          '23514',
          'new row for relation "coaster_submissions" violates check constraint "coaster_submissions_payload_check"',
        ),
      ),
    ).toMatch(/rejected/i)
  })

  it('maps the note CHECK violation to a length message', () => {
    expect(
      friendlySubmissionError(
        pgError(
          '23514',
          'new row for relation "coaster_submissions" violates check constraint "coaster_submissions_note_check"',
        ),
      ),
    ).toMatch(/1–2000 characters/)
  })

  it('leaves unknown CHECK constraints alone', () => {
    expect(
      friendlySubmissionError(
        pgError(
          '23514',
          'new row for relation "other_table" violates check constraint "other_check"',
        ),
      ),
    ).toBeNull()
  })

  it('maps an RLS violation on the submissions table', () => {
    expect(
      friendlySubmissionError(
        pgError(
          '42501',
          'new row violates row-level security policy for table "coaster_submissions"',
        ),
      ),
    ).toMatch(/refresh the page/i)
  })

  it('maps FK violations to the missing reference', () => {
    expect(
      friendlySubmissionError(
        pgError(
          '23503',
          'insert or update on table "coaster_submissions" violates foreign key constraint "coaster_submissions_park_id_fkey"',
        ),
      ),
    ).toMatch(/park no longer exists/i)
    expect(
      friendlySubmissionError(
        pgError(
          '23503',
          'insert or update on table "coaster_submissions" violates foreign key constraint "coaster_submissions_coaster_id_fkey"',
        ),
      ),
    ).toMatch(/coaster no longer exists/i)
  })

  it('returns null for unrelated errors so callers keep raw behavior', () => {
    expect(friendlySubmissionError(new Error('plain'))).toBeNull()
    expect(friendlySubmissionError(null)).toBeNull()
    expect(friendlySubmissionError('a string')).toBeNull()
    expect(friendlySubmissionError({ code: '23514', message: null })).toBeNull()
  })
})
