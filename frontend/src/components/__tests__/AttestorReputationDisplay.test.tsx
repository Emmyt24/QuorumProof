/**
 * AttestorReputationDisplay.test.tsx — issue #2159
 * Covers rendering with zero, one and many attestations, and placeholder
 * rendering when a score is missing (never NaN).
 */
import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import { AttestorReputationDisplay } from '../AttestorReputationDisplay';

const A = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWNN';
const B = 'GBAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWNN';

/** Returns the list item for an attestor, found via its full-address title attribute. */
function rowFor(address: string): HTMLElement {
  const row = screen.getByTitle(address).closest('li');
  if (!row) throw new Error(`No row rendered for ${address}`);
  return row as HTMLElement;
}

describe('AttestorReputationDisplay — attestation counts', () => {
  it('shows the empty message when there are no attestors', () => {
    render(<AttestorReputationDisplay attestors={[]} />);
    expect(screen.getByText('No attestors to display')).toBeInTheDocument();
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
  });

  it('omits the attestation count when an attestor has zero attestations', () => {
    render(
      <AttestorReputationDisplay
        attestors={[A]}
        reputationData={{ [A]: { score: 90, attestationCount: 0 } }}
      />,
    );
    expect(rowFor(A)).not.toHaveTextContent(/attestation/);
  });

  it('uses the singular for exactly one attestation', () => {
    render(
      <AttestorReputationDisplay
        attestors={[A]}
        reputationData={{ [A]: { score: 90, attestationCount: 1 } }}
      />,
    );
    const row = rowFor(A);
    expect(row).toHaveTextContent('· 1 attestation');
    expect(row).not.toHaveTextContent('1 attestations');
  });

  it('uses the plural for many attestations', () => {
    render(
      <AttestorReputationDisplay
        attestors={[A]}
        reputationData={{ [A]: { score: 75, attestationCount: 12 } }}
      />,
    );
    expect(rowFor(A)).toHaveTextContent('· 12 attestations');
  });

  it('shows the summary count of visible attestors', () => {
    render(<AttestorReputationDisplay attestors={[A, B]} />);
    expect(screen.getByText('2 of 2 attestors')).toBeInTheDocument();
  });

  it('shows the derived score for an attestor with no reputation data', () => {
    render(<AttestorReputationDisplay attestors={[A]} />);
    const scoreText = within(rowFor(A)).getByLabelText(/^Reputation score \d+, /);
    const value = Number(scoreText.textContent?.replace('★', '').trim());
    expect(Number.isFinite(value)).toBe(true);
    expect(value).toBeGreaterThanOrEqual(40);
    expect(value).toBeLessThanOrEqual(100);
  });
});

describe('AttestorReputationDisplay — missing score', () => {
  it('renders a placeholder instead of NaN when the score is missing', () => {
    render(
      <AttestorReputationDisplay
        attestors={[A]}
        reputationData={{ [A]: { attestationCount: 3 } as unknown as { score: number; attestationCount: number } }}
      />,
    );
    const row = rowFor(A);
    expect(row).not.toHaveTextContent('NaN');
    expect(row).toHaveTextContent('★ —');
    expect(row).toHaveTextContent('Unrated');
    expect(within(row).getByLabelText('Reputation score unavailable')).toBeInTheDocument();
    // The attestation count is still shown even though the score is unknown.
    expect(row).toHaveTextContent('· 3 attestations');
  });

  it('renders a placeholder when the score is not a finite number', () => {
    render(
      <AttestorReputationDisplay
        attestors={[A, B]}
        reputationData={{
          [A]: { score: Number.NaN, attestationCount: 0 },
          [B]: { score: 85, attestationCount: 2 },
        }}
      />,
    );
    expect(rowFor(A)).toHaveTextContent('★ —');
    expect(rowFor(A)).not.toHaveTextContent('NaN');
    expect(rowFor(B)).toHaveTextContent('★ 85');
  });

  it('does not draw a progress bar for an unrated attestor', () => {
    render(
      <AttestorReputationDisplay
        attestors={[A]}
        reputationData={{ [A]: { score: Number.NaN, attestationCount: 0 } }}
      />,
    );
    expect(within(rowFor(A)).queryByRole('progressbar')).not.toBeInTheDocument();
  });

  it('keeps unrated attestors out of a minimum-reputation filter', () => {
    render(
      <AttestorReputationDisplay
        attestors={[A, B]}
        reputationData={{
          [A]: { score: Number.NaN, attestationCount: 0 },
          [B]: { score: 90, attestationCount: 4 },
        }}
        minReputationFilter={50}
      />,
    );
    expect(screen.queryByTitle(A)).not.toBeInTheDocument();
    expect(screen.getByTitle(B)).toBeInTheDocument();
    expect(screen.getByText('1 of 2 attestors')).toBeInTheDocument();
  });
});
