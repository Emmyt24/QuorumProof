import {
  isConnected,
  setAllowed,
  getAddress,
} from '@stellar/freighter-api';
import type { WalletAdapter, WalletType } from './types';

export type WalletErrorCode =
  | 'NOT_INSTALLED'
  | 'NO_ADDRESS'
  | 'USER_REJECTED'
  | 'SIGNING_FAILED';

/** Typed error raised by wallet adapters so callers can branch on `code`. */
export class WalletError extends Error {
  readonly code: WalletErrorCode;

  constructor(code: WalletErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'WalletError';
    this.code = code;
  }
}

const REJECTION_PATTERN = /reject|den(y|ied)|declin|cancel/i;

export class FreighterAdapter implements WalletAdapter {
  readonly type: WalletType = 'freighter';
  readonly name = 'Freighter';
  readonly icon = '🦊';
  private _address: string | null = null;
  private _accountIndex: number = 0;

  async isAvailable(): Promise<boolean> {
    try {
      const result = await isConnected();
      return result.isConnected;
    } catch {
      return false;
    }
  }

  async connect(accountIndex: number = 0): Promise<string> {
    const connected = await isConnected();
    if (!connected.isConnected) {
      throw new WalletError('NOT_INSTALLED', 'Freighter extension not detected');
    }
    await setAllowed();
    const result = await getAddress();
    if (!result.address) {
      throw new WalletError('NO_ADDRESS', 'Failed to get address from Freighter');
    }
    this._address = result.address;
    this._accountIndex = accountIndex;
    return result.address;
  }

  disconnect(): void {
    this._address = null;
    this._accountIndex = 0;
  }

  isConnected(): boolean {
    return this._address !== null;
  }

  getAddress(): string | null {
    return this._address;
  }

  getAccountIndex(): number {
    return this._accountIndex;
  }

  async signTransaction(xdr: string): Promise<string> {
    const { signTransaction } = await import('@stellar/freighter-api');
    let result;
    try {
      result = await signTransaction(xdr);
    } catch (err) {
      throw toSigningError(err instanceof Error ? err.message : String(err), err);
    }
    if ('error' in result && result.error) {
      throw toSigningError(String(result.error), result.error);
    }
    return result.signedTxXdr;
  }
}

function toSigningError(message: string, cause: unknown): WalletError {
  return REJECTION_PATTERN.test(message)
    ? new WalletError('USER_REJECTED', message, { cause })
    : new WalletError('SIGNING_FAILED', message, { cause });
}
