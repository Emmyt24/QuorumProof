import { describe, it, expect, vi, beforeEach } from 'vitest';
import { exportToJSON, exportToCSV, downloadFile, buildQrSvg, exportToPDF } from '../lib/exportUtils';
import type { Credential } from '../lib/contracts/quorumProof';

const mockCredential: Credential = {
  id: BigInt(1),
  subject: 'GBUQWP3BOUZX34ULNQG23RQ6F4YUSXHTQSXUSMIQSTBE2EURIDVXL6B',
  issuer: 'GCZXWX4J3CKPF35VQ4XYVNIS7QQ5QEPL7SZLW5QJSTW2QC4QFSXZJWF',
  credential_type: 1,
  metadata_hash: new Uint8Array([1, 2, 3, 4, 5]),
  revoked: false,
  expires_at: BigInt(1704067200),
};

describe('Export Credentials', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('exportToJSON', () => {
    it('should export credentials to JSON format', () => {
      const result = exportToJSON([mockCredential]);
      const parsed = JSON.parse(result);

      expect(parsed).toHaveLength(1);
      expect(parsed[0].id).toBe('1');
      expect(parsed[0].subject).toBe(mockCredential.subject);
      expect(parsed[0].issuer).toBe(mockCredential.issuer);
      expect(parsed[0].revoked).toBe(false);
    });

    it('should handle multiple credentials', () => {
      const creds = [mockCredential, { ...mockCredential, id: BigInt(2) }];
      const result = exportToJSON(creds);
      const parsed = JSON.parse(result);

      expect(parsed).toHaveLength(2);
      expect(parsed[0].id).toBe('1');
      expect(parsed[1].id).toBe('2');
    });

    it('includes all required metadata fields', () => {
      const parsed = JSON.parse(exportToJSON([mockCredential]));
      const entry = parsed[0];
      expect(entry).toHaveProperty('id');
      expect(entry).toHaveProperty('subject');
      expect(entry).toHaveProperty('issuer');
      expect(entry).toHaveProperty('type');
      expect(entry).toHaveProperty('metadataHash');
      expect(entry).toHaveProperty('revoked');
      expect(entry).toHaveProperty('expiresAt');
      expect(entry).toHaveProperty('issuedAt');
    });

    it('serialises expires_at as null when not set', () => {
      const cred = { ...mockCredential, expires_at: null };
      const parsed = JSON.parse(exportToJSON([cred]));
      expect(parsed[0].expiresAt).toBeNull();
    });
  });

  describe('exportToCSV', () => {
    it('should export credentials to CSV format', () => {
      const result = exportToCSV([mockCredential]);
      const lines = result.split('\n');

      expect(lines[0]).toContain('ID');
      expect(lines[0]).toContain('Subject');
      expect(lines[1]).toContain('1');
      expect(lines[1]).toContain(mockCredential.subject);
    });

    it('should properly escape CSV values', () => {
      const result = exportToCSV([mockCredential]);
      const lines = result.split('\n');

      // All values should be quoted
      expect(lines[1]).toMatch(/^".*",".*",".*"/);
    });
  });

  describe('downloadFile', () => {
    it('should create and trigger download', () => {
      const createElementSpy = vi.spyOn(document, 'createElement');
      const appendChildSpy = vi.spyOn(document.body, 'appendChild');
      const removeChildSpy = vi.spyOn(document.body, 'removeChild');

      downloadFile('test content', 'test.json', 'application/json');

      expect(createElementSpy).toHaveBeenCalledWith('a');
      expect(appendChildSpy).toHaveBeenCalled();
      expect(removeChildSpy).toHaveBeenCalled();
    });
  });

  describe('buildQrSvg', () => {
    it('renders a local SVG with no external URL', () => {
      const svg = buildQrSvg('https://app.example.com/verify?id=7');
      expect(svg.startsWith('<svg')).toBe(true);
      expect(svg).not.toMatch(/https?:\/\//);
      expect(svg).not.toContain('googleapis');
    });

    it('produces different output for different payloads', () => {
      expect(buildQrSvg('https://a.example/verify?id=1')).not.toBe(buildQrSvg('https://a.example/verify?id=2'));
    });
  });

  describe('exportToPDF', () => {
    // exportToPDF renders the HTML into a Blob and opens it via a blob: URL
    // (window.open(URL.createObjectURL(blob), '_blank')), rather than opening
    // a blank window and calling document.write into it -- so these tests
    // capture the Blob passed to URL.createObjectURL and read its contents.
    it('opens a new window with credential data', async () => {
      const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
      let capturedBlob: Blob | undefined;
      const createObjectURLSpy = vi
        .spyOn(URL, 'createObjectURL')
        .mockImplementation((blob: Blob) => {
          capturedBlob = blob;
          return 'blob:mock-url';
        });

      await exportToPDF(mockCredential, 'https://example.com');

      expect(openSpy).toHaveBeenCalledWith('blob:mock-url', '_blank', 'noopener,noreferrer');
      expect(capturedBlob).toBeInstanceOf(Blob);

      const html = await capturedBlob!.text();
      expect(html).toContain(mockCredential.id.toString());
      expect(html).toContain(mockCredential.subject);
      expect(html).toContain(mockCredential.issuer);
      // QR code rendered inline, not fetched from a third party
      expect(html).toContain('<svg');
      expect(html).not.toContain('chart.googleapis.com');
      // Verify link present
      expect(html).toContain(`/verify?id=${mockCredential.id}`);

      createObjectURLSpy.mockRestore();
    });

    it('does nothing when window.open returns null', async () => {
      vi.spyOn(window, 'open').mockReturnValue(null);
      await expect(exportToPDF(mockCredential, 'https://example.com')).resolves.toBeUndefined();
    });

    it('makes no requests to third-party hosts and embeds its fonts', async () => {
      vi.spyOn(window, 'open').mockReturnValue(null);
      let capturedBlob: Blob | undefined;
      const createObjectURLSpy = vi
        .spyOn(URL, 'createObjectURL')
        .mockImplementation((blob: Blob) => {
          capturedBlob = blob;
          return 'blob:mock-url';
        });

      await exportToPDF(mockCredential, 'https://example.com');

      const html = await capturedBlob!.text();
      // No external stylesheets, font hosts or image hosts
      expect(html).not.toMatch(/<link\b/i);
      expect(html).not.toMatch(/fonts\.(googleapis|gstatic)\.com/);
      expect(html).not.toMatch(/<img\b/i);
      // Fonts are inlined as data URIs so the page renders offline
      expect(html).toContain("font-family: 'Inter'");
      expect(html).toContain("font-family: 'JetBrains Mono'");
      expect(html).toMatch(/src: url\(data:font\/woff2;base64,/);

      createObjectURLSpy.mockRestore();
    });

    it('marks revoked credentials in the PDF', async () => {
      vi.spyOn(window, 'open').mockReturnValue(null);
      let capturedBlob: Blob | undefined;
      const createObjectURLSpy = vi
        .spyOn(URL, 'createObjectURL')
        .mockImplementation((blob: Blob) => {
          capturedBlob = blob;
          return 'blob:mock-url';
        });

      await exportToPDF({ ...mockCredential, revoked: true }, 'https://example.com');

      const html = await capturedBlob!.text();
      expect(html).toContain('Revoked');

      createObjectURLSpy.mockRestore();
    });
  });
});
