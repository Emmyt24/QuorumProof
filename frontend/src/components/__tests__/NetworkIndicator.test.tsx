import { render, screen, act } from '@testing-library/react';
import '@testing-library/jest-dom';
import { beforeEach, describe, expect, it } from 'vitest';
import { NetworkIndicator } from '../NetworkIndicator';
import { NetworkProvider } from '../../context/NetworkContext';
import { setNetwork } from '../../lib/networkConfig';

function renderIndicator() {
  return render(
    <NetworkProvider>
      <NetworkIndicator />
    </NetworkProvider>,
  );
}

describe('NetworkIndicator', () => {
  beforeEach(() => {
    act(() => setNetwork('testnet'));
  });

  it('labels the testnet network', () => {
    renderIndicator();
    expect(screen.getByText('Testnet')).toBeInTheDocument();
    expect(screen.getByText('Testnet')).toHaveClass('network-badge--testnet');
  });

  it('labels the futurenet network', () => {
    act(() => setNetwork('futurenet'));
    renderIndicator();
    expect(screen.getByText('Futurenet')).toBeInTheDocument();
    expect(screen.getByText('Futurenet')).toHaveClass('network-badge--futurenet');
  });

  it('labels the mainnet network', () => {
    act(() => setNetwork('mainnet'));
    renderIndicator();
    expect(screen.getByText('Mainnet')).toBeInTheDocument();
    expect(screen.getByText('Mainnet')).toHaveClass('network-badge--mainnet');
  });

  it('updates the label after a network switch', () => {
    renderIndicator();
    expect(screen.getByText('Testnet')).toBeInTheDocument();

    act(() => setNetwork('mainnet'));

    expect(screen.queryByText('Testnet')).not.toBeInTheDocument();
    expect(screen.getByText('Mainnet')).toHaveClass('network-badge--mainnet');
  });
});
