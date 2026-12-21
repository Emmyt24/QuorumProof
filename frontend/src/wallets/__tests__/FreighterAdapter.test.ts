import { describe, it, expect, vi, beforeEach } from 'vitest';

const freighter = vi.hoisted(() => ({
  isConnected: vi.fn(),
  setAllowed: vi.fn(),
  getAddress: vi.fn(),
  signTransaction: vi.fn(),
}));

vi.mock('@stellar/freighter-api', () => freighter);

import { FreighterAdapter, WalletError } from '../FreighterAdapter';

const ADDRESS_A = 'GAXMCLWLFVD4KELSYDTC35U3OWVEH37RCLJLQ3BX4UD4EW7J5YPAHH';
const ADDRESS_B = 'GBXAZ3IYLC7DRQYRSXDPBU4MROQ4PKHQIIHEACHPAHM5ZHMIG5SMH2GP';

describe('FreighterAdapter', () => {
  let adapter: FreighterAdapter;

  beforeEach(() => {
    vi.clearAllMocks();
    adapter = new FreighterAdapter();
    freighter.isConnected.mockResolvedValue({ isConnected: true });
    freighter.setAllowed.mockResolvedValue({ isAllowed: true });
    freighter.getAddress.mockResolvedValue({ address: ADDRESS_A });
  });

  describe('connect / disconnect', () => {
    it('connects and exposes the address returned by Freighter', async () => {
      await expect(adapter.connect()).resolves.toBe(ADDRESS_A);
      expect(adapter.isConnected()).toBe(true);
      expect(adapter.getAddress()).toBe(ADDRESS_A);
      expect(freighter.setAllowed).toHaveBeenCalledTimes(1);
    });

    it('stores the requested account index', async () => {
      await adapter.connect(3);
      expect(adapter.getAccountIndex()).toBe(3);
    });

    it('clears address and account index on disconnect', async () => {
      await adapter.connect(2);
      adapter.disconnect();
      expect(adapter.isConnected()).toBe(false);
      expect(adapter.getAddress()).toBeNull();
      expect(adapter.getAccountIndex()).toBe(0);
    });

    it('reflects a switched account when connecting again', async () => {
      await adapter.connect();
      freighter.getAddress.mockResolvedValue({ address: ADDRESS_B });

      await expect(adapter.connect()).resolves.toBe(ADDRESS_B);
      expect(adapter.getAddress()).toBe(ADDRESS_B);
    });

    it('throws a NOT_INSTALLED WalletError when the extension is missing', async () => {
      freighter.isConnected.mockResolvedValue({ isConnected: false });

      const error = await adapter.connect().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(WalletError);
      expect((error as WalletError).code).toBe('NOT_INSTALLED');
      expect(adapter.isConnected()).toBe(false);
      expect(freighter.setAllowed).not.toHaveBeenCalled();
    });

    it('throws a NO_ADDRESS WalletError when Freighter returns no address', async () => {
      freighter.getAddress.mockResolvedValue({ address: '' });

      const error = await adapter.connect().catch((e: unknown) => e);
      expect((error as WalletError).code).toBe('NO_ADDRESS');
      expect(adapter.isConnected()).toBe(false);
    });
  });

  describe('isAvailable', () => {
    it('returns true when the extension reports connected', async () => {
      await expect(adapter.isAvailable()).resolves.toBe(true);
    });

    it('returns false when the extension is not installed', async () => {
      freighter.isConnected.mockResolvedValue({ isConnected: false });
      await expect(adapter.isAvailable()).resolves.toBe(false);
    });

    it('returns false instead of throwing when the extension probe fails', async () => {
      freighter.isConnected.mockRejectedValue(new Error('no window.freighter'));
      await expect(adapter.isAvailable()).resolves.toBe(false);
    });
  });

  describe('signTransaction', () => {
    it('returns the signed XDR on success', async () => {
      freighter.signTransaction.mockResolvedValue({ signedTxXdr: 'signed-xdr' });
      await expect(adapter.signTransaction('unsigned-xdr')).resolves.toBe('signed-xdr');
      expect(freighter.signTransaction).toHaveBeenCalledWith('unsigned-xdr');
    });

    it('surfaces a rejected signature as a USER_REJECTED WalletError', async () => {
      freighter.signTransaction.mockResolvedValue({
        error: 'User rejected the request',
      });

      const error = await adapter.signTransaction('xdr').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(WalletError);
      expect((error as WalletError).code).toBe('USER_REJECTED');
      expect((error as WalletError).message).toBe('User rejected the request');
    });

    it('surfaces other signing errors as a SIGNING_FAILED WalletError', async () => {
      freighter.signTransaction.mockResolvedValue({
        error: 'Network passphrase mismatch',
      });

      const error = await adapter.signTransaction('xdr').catch((e: unknown) => e);
      expect((error as WalletError).code).toBe('SIGNING_FAILED');
    });

    it('wraps a thrown rejection as a typed WalletError with the original cause', async () => {
      const original = new Error('Request denied by user');
      freighter.signTransaction.mockRejectedValue(original);

      const error = await adapter.signTransaction('xdr').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(WalletError);
      expect((error as WalletError).code).toBe('USER_REJECTED');
      expect((error as WalletError).cause).toBe(original);
    });
  });
});
