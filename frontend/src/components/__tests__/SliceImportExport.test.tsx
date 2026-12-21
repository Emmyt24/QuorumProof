/**
 * SliceImportExport.test.tsx — issue #2156
 * Covers import of valid and malformed slice files, the size limit, and an
 * export → import round-trip.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import { SliceImportExport, MAX_IMPORT_BYTES } from '../SliceImportExport';
import type { SliceDraft } from '../../lib/sliceBuilderUtils';

const DRAFT: SliceDraft = {
  attestors: [
    { id: 'a1', address: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWNN', role: 'University', weight: 2 },
    { id: 'a2', address: 'GBAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWNN', role: 'Employer', weight: 1 },
  ],
  threshold: 2,
};

function validExportFile(draft: SliceDraft = DRAFT): File {
  const body = JSON.stringify({ version: 1, exportedAt: '2026-01-01T00:00:00.000Z', ...draft });
  return new File([body], 'quorum-slice.json', { type: 'application/json' });
}

function getFileInput(): HTMLInputElement {
  return screen.getByTestId('import-slice-input') as HTMLInputElement;
}

function uploadFile(file: File) {
  fireEvent.change(getFileInput(), { target: { files: [file] } });
}

describe('SliceImportExport — import', () => {
  it('imports a valid slice file and reports success', async () => {
    const onImport = vi.fn();
    render(<SliceImportExport slice={DRAFT} onImport={onImport} />);

    uploadFile(validExportFile());

    await waitFor(() => expect(onImport).toHaveBeenCalledTimes(1));
    expect(onImport).toHaveBeenCalledWith(DRAFT);
    expect(await screen.findByTestId('import-success')).toHaveTextContent('Slice configuration imported.');
    expect(screen.queryByTestId('import-error')).not.toBeInTheDocument();
  });

  it('rejects a file that is not valid JSON', async () => {
    const onImport = vi.fn();
    render(<SliceImportExport slice={DRAFT} onImport={onImport} />);

    uploadFile(new File(['{not json'], 'bad.json', { type: 'application/json' }));

    expect(await screen.findByTestId('import-error')).toHaveTextContent('Invalid JSON file.');
    expect(onImport).not.toHaveBeenCalled();
    expect(screen.queryByTestId('import-success')).not.toBeInTheDocument();
  });

  it('rejects valid JSON that is not a slice export (wrong version)', async () => {
    const onImport = vi.fn();
    render(<SliceImportExport slice={DRAFT} onImport={onImport} />);

    const body = JSON.stringify({ version: 2, attestors: [], threshold: 1 });
    uploadFile(new File([body], 'wrong.json', { type: 'application/json' }));

    expect(await screen.findByTestId('import-error')).toHaveTextContent('Unrecognised slice export format.');
    expect(onImport).not.toHaveBeenCalled();
  });

  it('rejects a file with a non-numeric threshold', async () => {
    const onImport = vi.fn();
    render(<SliceImportExport slice={DRAFT} onImport={onImport} />);

    const body = JSON.stringify({ version: 1, attestors: [], threshold: 'two' });
    uploadFile(new File([body], 'wrong.json', { type: 'application/json' }));

    expect(await screen.findByTestId('import-error')).toHaveTextContent('Unrecognised slice export format.');
    expect(onImport).not.toHaveBeenCalled();
  });

  it('refuses an oversized file without reading or importing it', async () => {
    const onImport = vi.fn();
    render(<SliceImportExport slice={DRAFT} onImport={onImport} />);

    const big = new File(['x'], 'huge.json', { type: 'application/json' });
    // Report a size over the limit without allocating a real megabyte in the test.
    Object.defineProperty(big, 'size', { value: MAX_IMPORT_BYTES + 1 });
    const textSpy = vi.spyOn(big, 'text');

    uploadFile(big);

    expect(await screen.findByTestId('import-error')).toHaveTextContent('File is too large');
    expect(textSpy).not.toHaveBeenCalled();
    expect(onImport).not.toHaveBeenCalled();
  });

  it('accepts a file exactly at the size limit', async () => {
    const onImport = vi.fn();
    render(<SliceImportExport slice={DRAFT} onImport={onImport} />);

    const file = validExportFile();
    Object.defineProperty(file, 'size', { value: MAX_IMPORT_BYTES });

    uploadFile(file);

    await waitFor(() => expect(onImport).toHaveBeenCalledTimes(1));
  });
});

describe('SliceImportExport — export round-trip', () => {
  let createObjectURL: ReturnType<typeof vi.fn>;
  let clickSpy: ReturnType<typeof vi.spyOn>;
  let capturedBlob: Blob | null;

  beforeEach(() => {
    capturedBlob = null;
    createObjectURL = vi.fn((blob: Blob) => {
      capturedBlob = blob;
      return 'blob:mock-slice';
    });
    URL.createObjectURL = createObjectURL as unknown as typeof URL.createObjectURL;
    URL.revokeObjectURL = vi.fn();
    // jsdom does not implement downloads; stop the anchor click from navigating.
    clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  });

  afterEach(() => {
    clickSpy.mockRestore();
    vi.restoreAllMocks();
  });

  it('disables export when there is no slice', () => {
    render(<SliceImportExport slice={null} onImport={vi.fn()} />);
    expect(screen.getByTestId('export-slice-btn')).toBeDisabled();
    expect(screen.getByText('Add attestors to enable export.')).toBeInTheDocument();
  });

  it('exports a slice that imports back to the same draft', async () => {
    const onImport = vi.fn();
    render(<SliceImportExport slice={DRAFT} onImport={onImport} />);

    fireEvent.click(screen.getByTestId('export-slice-btn'));

    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(capturedBlob).not.toBeNull();

    const exported = JSON.parse(await capturedBlob!.text());
    expect(exported.version).toBe(1);
    expect(typeof exported.exportedAt).toBe('string');

    uploadFile(new File([await capturedBlob!.text()], 'quorum-slice.json', { type: 'application/json' }));

    await waitFor(() => expect(onImport).toHaveBeenCalledTimes(1));
    expect(onImport).toHaveBeenCalledWith(DRAFT);
  });
});
