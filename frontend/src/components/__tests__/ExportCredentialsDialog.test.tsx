/**
 * ExportCredentialsDialog.test.tsx — issue #2157
 * Covers per-format export content, the read-permission filter, and the
 * cancel / error paths.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import { ExportCredentialsDialog } from '../ExportCredentialsDialog';
import type { Credential } from '../../lib/contracts/quorumProof';

const makeCred = (id: number, overrides: Partial<Credential> = {}): Credential => ({
  id: BigInt(id),
  subject: `GSUBJECT${id}`,
  issuer: `GISSUER${id}`,
  credential_type: 1,
  metadata_hash: new Uint8Array([id, 2, 3]),
  revoked: false,
  expires_at: null,
  ...overrides,
});

const CREDS = [makeCred(1), makeCred(2, { revoked: true })];

let capturedBlobs: Blob[];
let clickSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  capturedBlobs = [];
  URL.createObjectURL = vi.fn((blob: Blob) => {
    capturedBlobs.push(blob);
    return `blob:mock-${capturedBlobs.length}`;
  });
  URL.revokeObjectURL = vi.fn();
  // jsdom does not implement downloads; stop anchor clicks from navigating.
  clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  vi.spyOn(window, 'open').mockImplementation(() => null);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function chooseFormat(label: 'JSON' | 'CSV' | 'PDF') {
  fireEvent.click(screen.getByLabelText(label));
}

function clickExport() {
  fireEvent.click(screen.getByRole('button', { name: /^Export as|^Exporting/ }));
}

describe('ExportCredentialsDialog — export content', () => {
  it('defaults to JSON and exports the expected records', async () => {
    const onClose = vi.fn();
    render(<ExportCredentialsDialog credentials={CREDS} onClose={onClose} />);

    expect(screen.getByLabelText('JSON')).toBeChecked();
    clickExport();

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(clickSpy).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(await capturedBlobs[0].text());
    expect(parsed.map((r: { id: string }) => r.id)).toEqual(['1', '2']);
    expect(parsed[1].revoked).toBe(true);
  });

  it('exports CSV with a header row and one line per credential', async () => {
    render(<ExportCredentialsDialog credentials={CREDS} onClose={vi.fn()} />);

    chooseFormat('CSV');
    expect(screen.getByRole('button', { name: 'Export as CSV' })).toBeInTheDocument();
    clickExport();

    await waitFor(() => expect(capturedBlobs).toHaveLength(1));
    const lines = (await capturedBlobs[0].text()).split('\n');
    expect(lines[0]).toContain('ID');
    expect(lines[0]).toContain('Revoked');
    expect(lines).toHaveLength(3);
    expect(lines[2]).toContain('GSUBJECT2');
    expect(lines[2]).toContain('"Yes"');
  });

  it('exports a single credential as PDF into a new window', async () => {
    const onClose = vi.fn();
    render(<ExportCredentialsDialog credentials={[makeCred(7)]} onClose={onClose} />);

    chooseFormat('PDF');
    expect(screen.getByText(/PDF includes a styled credential template/)).toBeInTheDocument();
    clickExport();

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(window.open).toHaveBeenCalledTimes(1);
    const html = await capturedBlobs[0].text();
    expect(html).toContain('QuorumProof Credential #7');
  });

  it('shows the credential count in the summary text', () => {
    render(<ExportCredentialsDialog credentials={CREDS} onClose={vi.fn()} />);
    expect(screen.getByText('Exporting 2 credential(s) as JSON')).toBeInTheDocument();
  });
});

describe('ExportCredentialsDialog — read permission', () => {
  it('does not export records the user cannot read', async () => {
    const hidden = makeCred(3);
    const visible = makeCred(4);
    const canRead = vi.fn((c: Credential) => c.id !== BigInt(3));

    render(
      <ExportCredentialsDialog credentials={[hidden, visible]} canRead={canRead} onClose={vi.fn()} />,
    );

    expect(screen.getByText('Exporting 1 credential(s) as JSON')).toBeInTheDocument();
    clickExport();

    await waitFor(() => expect(capturedBlobs).toHaveLength(1));
    const parsed = JSON.parse(await capturedBlobs[0].text());
    expect(parsed.map((r: { id: string }) => r.id)).toEqual(['4']);
    expect(await capturedBlobs[0].text()).not.toContain('GSUBJECT3');
  });

  it('disables export when the user can read none of the records', () => {
    render(
      <ExportCredentialsDialog credentials={CREDS} canRead={() => false} onClose={vi.fn()} />,
    );
    expect(screen.getByRole('button', { name: 'Export as JSON' })).toBeDisabled();
    expect(screen.getByText('Exporting 0 credential(s) as JSON')).toBeInTheDocument();
  });

  it('exports everything when no permission check is supplied', async () => {
    render(<ExportCredentialsDialog credentials={CREDS} onClose={vi.fn()} />);
    expect(screen.getByText('Exporting 2 credential(s) as JSON')).toBeInTheDocument();
  });
});

describe('ExportCredentialsDialog — cancel and error states', () => {
  it('closes without exporting when Cancel is clicked', () => {
    const onClose = vi.fn();
    render(<ExportCredentialsDialog credentials={CREDS} onClose={onClose} />);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(clickSpy).not.toHaveBeenCalled();
  });

  it('closes when the × button is clicked', () => {
    const onClose = vi.fn();
    render(<ExportCredentialsDialog credentials={CREDS} onClose={onClose} />);

    fireEvent.click(screen.getByRole('button', { name: '×' }));

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('logs the error and still closes when the download fails', async () => {
    const onClose = vi.fn();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    URL.createObjectURL = vi.fn(() => {
      throw new Error('blob failed');
    });
    render(<ExportCredentialsDialog credentials={CREDS} onClose={onClose} />);

    clickExport();

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(consoleError).toHaveBeenCalledWith('Export failed:', expect.any(Error));
    expect(clickSpy).not.toHaveBeenCalled();
  });
});
