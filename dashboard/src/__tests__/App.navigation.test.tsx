import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import App from '../App'

/**
 * The card is replaced with a stub that reports a chosen ID to `onNavigate`,
 * so the App's ID guard can be exercised with IDs a real card would never emit.
 */
const emitted = vi.hoisted(() => ({ id: '' }))

vi.mock('../components/CredentialCard', () => ({
  CredentialCard: ({ credential, onNavigate }: {
    credential: { id: string; title: string }
    onNavigate?: (id: string) => void
  }) => (
    <button type="button" onClick={() => onNavigate?.(emitted.id || credential.id)}>
      stub-{credential.title}
    </button>
  ),
}))

vi.mock('../components/LiveDashboard', () => ({
  LiveDashboard: () => <div />,
}))

describe('dashboard App navigation guard (#2166)', () => {
  beforeEach(() => {
    emitted.id = ''
  })

  it('ignores an ID that does not belong to any known credential', () => {
    const { container } = render(<App />)
    emitted.id = '0xNOT_A_REAL_CREDENTIAL'

    fireEvent.click(screen.getAllByRole('button')[0])

    expect(screen.queryByText(/Selected Credential ID:/)).not.toBeInTheDocument()
    expect(container.querySelector('.attestation-section')).toBeNull()
  })
})
