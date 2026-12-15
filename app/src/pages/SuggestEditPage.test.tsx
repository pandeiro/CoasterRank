import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import SuggestEditPage from './SuggestEditPage'
import { useAuth } from '../lib/auth-context'
import {
  getMySubmissions,
  submitEditSuggestion,
  useCoaster,
  useManufacturers,
  useParks,
} from '../lib/coasters'
import { makeManufacturer, makePark, makeRankingRow } from '../test/fixtures'

vi.mock('../lib/auth-context', () => ({
  useAuth: vi.fn(),
}))

vi.mock('../lib/coasters', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/coasters')>()
  return {
    ...actual,
    useCoaster: vi.fn(),
    useParks: vi.fn(),
    useManufacturers: vi.fn(),
    getMySubmissions: vi.fn(),
    submitEditSuggestion: vi.fn(),
    SUBMISSION_PENDING_CAP: 5,
  }
})

vi.mock('../components/ConfirmEmailGate', () => ({
  default: ({ email }: { email?: string }) => <div data-testid="confirm-gate">{email}</div>,
}))

// Fixture ids must be well-formed UUIDs: the form schema-gates ids the same
// way the DB payload CHECK shapes manufacturer ids (existence stays the FK's
// job, but shape is validated client-side).
const COASTER_ID = 'cccccccc-1111-4111-8111-111111111111'
const PARK_ID = 'dddddddd-1111-4111-8111-111111111111'
const ZAMPERLA_ID = 'eeeeeeee-1111-4111-8111-111111111111'
const INTAMIN_ID = 'ffffffff-1111-4111-8111-111111111111'

const coaster = makeRankingRow({
  id: COASTER_ID,
  name: 'Steel Vengeance',
  slug: 'steel-vengeance',
  park_id: PARK_ID,
  status: 'operating',
  material: 'hybrid',
  height_m: 62,
  speed_kmh: 119,
  length_m: 1700,
  inversions: 4,
  manufacturer_id: ZAMPERLA_ID,
  manufacturer_ids: [ZAMPERLA_ID],
  manufacturer_names: ['Zamperla'],
})

const parks = [makePark({ id: PARK_ID, name: 'Cedar Point' })]

const manufacturers = [
  makeManufacturer({ id: ZAMPERLA_ID, name: 'Zamperla', slug: 'zamperla' }),
  makeManufacturer({ id: INTAMIN_ID, name: 'Intamin AG', slug: 'intamin' }),
]

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/coasters/steel-vengeance/suggest-edit']}>
        <Routes>
          <Route path="/coasters/:slug/suggest-edit" element={<SuggestEditPage />} />
          <Route path="/coasters/:slug" element={<div data-testid="coaster-detail" />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

describe('SuggestEditPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(useAuth).mockReturnValue({
      user: { id: 'u1', email: 'test@example.com' },
      isConfirmed: true,
    } as never)
    vi.mocked(useCoaster).mockReturnValue({
      data: coaster,
      isPending: false,
      isError: false,
    } as never)
    vi.mocked(useParks).mockReturnValue({ data: parks } as never)
    vi.mocked(useManufacturers).mockReturnValue({ data: manufacturers } as never)
    vi.mocked(getMySubmissions).mockResolvedValue([])
    vi.mocked(submitEditSuggestion).mockResolvedValue({ id: 'e1' } as never)
  })

  it('prefills current values and blocks submit with no changes', async () => {
    renderPage()
    expect(await screen.findByDisplayValue('Steel Vengeance')).toBeInTheDocument()
    expect(screen.getByDisplayValue('Cedar Point')).toBeInTheDocument()
    expect(screen.getByText('No changes yet.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /suggest edit/i })).toBeDisabled()
  })

  it('counts changes live and submits only the diff', async () => {
    const user = userEvent.setup()
    renderPage()
    const height = await screen.findByLabelText(/height \(m\)/i)
    await user.clear(height)
    await user.type(height, '63')
    expect(await screen.findByText('1 change proposed.')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /suggest edit/i }))
    expect(vi.mocked(submitEditSuggestion).mock.calls[0][0]).toEqual({
      coaster_id: COASTER_ID,
      coaster_name: 'Steel Vengeance',
      park_name: 'Cedar Point',
      park_id: PARK_ID,
      suggested_fields: { height_m: 63 },
      note: null,
    })
  })

  it('proposes a lineage swap (remove old, add new) and carries the note', async () => {
    const user = userEvent.setup()
    renderPage()
    const manufacturer = await screen.findByLabelText(/manufacturers/i)
    await user.click(screen.getByRole('button', { name: /remove zamperla/i }))
    await user.type(manufacturer, 'Intamin')
    await user.click(screen.getByText('Intamin AG'))
    expect(await screen.findByText('1 change proposed.')).toBeInTheDocument()
    await user.type(screen.getByLabelText(/note \(optional\)/i), 'Per RCDB, built by Intamin.')
    await user.click(screen.getByRole('button', { name: /suggest edit/i }))
    expect(vi.mocked(submitEditSuggestion).mock.calls[0][0]).toMatchObject({
      suggested_fields: { manufacturer_ids: [INTAMIN_ID] },
      note: 'Per RCDB, built by Intamin.',
    })
  })

  it('proposes a multi-manufacturer lineage in pick order', async () => {
    const user = userEvent.setup()
    renderPage()
    const manufacturer = await screen.findByLabelText(/manufacturers/i)
    // Adding on top of the existing lineage: the new pick leads ("newest
    // wins" default), the seeded manufacturer follows.
    await user.type(manufacturer, 'Intamin')
    await user.click(screen.getByText('Intamin AG'))
    await user.click(screen.getByRole('button', { name: /suggest edit/i }))
    expect(vi.mocked(submitEditSuggestion).mock.calls[0][0]).toMatchObject({
      suggested_fields: { manufacturer_ids: [INTAMIN_ID, ZAMPERLA_ID] },
    })
  })

  it('proposes a new manufacturer alongside the existing lineage', async () => {
    const user = userEvent.setup()
    renderPage()
    const manufacturer = await screen.findByLabelText(/manufacturers/i)
    // The proposed entry leads (newest wins) → position 0 (primary);
    // the seeded Zamperla id backfills position 1.
    await user.type(manufacturer, 'Gerstlauer')
    await user.click(screen.getByTestId('propose-option'))
    await user.click(screen.getByRole('button', { name: /suggest edit/i }))
    expect(vi.mocked(submitEditSuggestion).mock.calls[0][0]).toMatchObject({
      suggested_fields: {
        manufacturer_ids: [ZAMPERLA_ID],
        proposed_manufacturers: [{ name: 'Gerstlauer', position: 0 }],
      },
    })
  })

  it('proposes a move to a NEW park with location metadata', async () => {
    const user = userEvent.setup()
    renderPage()
    const park = await screen.findByLabelText(/park/i)
    // Free text with no suggestion click → a new-park proposal.
    await user.clear(park)
    await user.type(park, 'Indiana Beach')
    expect(screen.getByText(/new park “Indiana Beach”/i)).toBeInTheDocument()
    await user.type(screen.getByLabelText('City'), 'Monticello')
    // park_location + the park move count as two changes.
    expect(await screen.findByText('2 changes proposed.')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /suggest edit/i }))
    const payload = vi.mocked(submitEditSuggestion).mock.calls[0][0]
    expect(payload).toMatchObject({
      park_id: null,
      park_name: 'Indiana Beach',
      suggested_fields: { park_location: { city: 'Monticello' } },
    })
  })

  it('navigates back to the coaster on cancel', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole('button', { name: /cancel/i }))
    expect(screen.getByTestId('coaster-detail')).toBeInTheDocument()
  })

  it('blocks out-of-range stats at the schema gate without calling submit', async () => {
    const user = userEvent.setup()
    renderPage()
    const height = await screen.findByLabelText(/height \(m\)/i)
    await user.clear(height)
    await user.type(height, '9999')
    await user.click(screen.getByRole('button', { name: /suggest edit/i }))
    // The message renders both inline at the field and in the error toast.
    expect(await screen.findAllByText(/height must be between 0 and 500/i)).not.toHaveLength(0)
    expect(submitEditSuggestion).not.toHaveBeenCalled()
  })

  it('shows a friendly toast for a known constraint error', async () => {
    const user = userEvent.setup()
    // PostgrestError shape — the raw message is cryptic, the friendly text is
    // not (see #267 for how users first hit this class of error).
    vi.mocked(submitEditSuggestion).mockRejectedValue({
      code: '23514',
      message:
        'new row for relation "coaster_submissions" violates check constraint "coaster_submissions_note_check"',
    })
    renderPage()
    const height = await screen.findByLabelText(/height \(m\)/i)
    await user.clear(height)
    await user.type(height, '120')
    await user.click(screen.getByRole('button', { name: /suggest edit/i }))

    expect(await screen.findByText(/note must be 1–2000 characters/i)).toBeInTheDocument()
    expect(screen.queryByText(/violates check constraint/i)).not.toBeInTheDocument()
  })

  it('shows the email gate when not confirmed', async () => {
    vi.mocked(useAuth).mockReturnValue({
      user: { id: 'u1', email: 'test@example.com' },
      isConfirmed: false,
    } as never)
    renderPage()
    expect(await screen.findByTestId('confirm-gate')).toBeInTheDocument()
  })
})
