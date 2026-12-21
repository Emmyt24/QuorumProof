import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'
import App from '../App'

// The live feed opens a WebSocket on mount; it is not part of this routing test.
vi.mock('../components/LiveDashboard', () => ({
  LiveDashboard: () => <div data-testid="live-dashboard" />,
}))

const ATTESTED_ID = '0x1a2b3c4d5e6f7g8h9i0j1k2l3m4n5o6p'
const ATTESTED_TITLE = 'Bachelor of Science in Computer Science'
const REVOKED_TITLE = 'AWS Certified Solutions Architect'

function cardFor(title: string) {
  return screen.getByRole('button', { name: new RegExp(`^${title} credential`) })
}

describe('dashboard App (#2166)', () => {
  it('renders the page header and the live dashboard section', () => {
    render(<App />)

    expect(screen.getByRole('heading', { name: 'QuorumProof Dashboard' })).toBeInTheDocument()
    expect(screen.getByTestId('live-dashboard')).toBeInTheDocument()
  })

  it('renders a card for every credential in the list', () => {
    render(<App />)

    const cards = screen.getAllByRole('button', { name: /credential, status:/ })
    expect(cards).toHaveLength(5)
  })

  it('shows no selection and no attestation panel initially', () => {
    const { container } = render(<App />)

    expect(screen.queryByText(/Selected Credential ID:/)).not.toBeInTheDocument()
    expect(container.querySelector('.attestation-section')).toBeNull()
  })

  it('navigating to a credential passes its valid ID and opens the attestation panel', () => {
    const { container } = render(<App />)

    fireEvent.click(cardFor(ATTESTED_TITLE))

    expect(screen.getByText(`Selected Credential ID: ${ATTESTED_ID}`)).toBeInTheDocument()
    expect(container.querySelector('.attestation-section')).not.toBeNull()
  })

  it('opens the same credential when navigated with the keyboard', () => {
    render(<App />)

    fireEvent.keyDown(cardFor(ATTESTED_TITLE), { key: 'Enter' })

    expect(screen.getByText(`Selected Credential ID: ${ATTESTED_ID}`)).toBeInTheDocument()
  })

  it('does not navigate to a revoked credential', () => {
    const { container } = render(<App />)

    fireEvent.click(cardFor(REVOKED_TITLE))

    expect(screen.queryByText(/Selected Credential ID:/)).not.toBeInTheDocument()
    expect(container.querySelector('.attestation-section')).toBeNull()
  })

  it('clears the selection and closes the attestation panel', () => {
    const { container } = render(<App />)
    fireEvent.click(cardFor(ATTESTED_TITLE))

    const selection = screen.getByText(/Selected Credential ID:/).parentElement as HTMLElement
    fireEvent.click(within(selection).getByRole('button', { name: 'Clear Selection' }))

    expect(screen.queryByText(/Selected Credential ID:/)).not.toBeInTheDocument()
    expect(container.querySelector('.attestation-section')).toBeNull()
  })

  it('closes the attestation panel with its Close button', () => {
    const { container } = render(<App />)
    fireEvent.click(cardFor(ATTESTED_TITLE))

    fireEvent.click(container.querySelector('.close-attestation') as HTMLElement)

    expect(container.querySelector('.attestation-section')).toBeNull()
  })
})
