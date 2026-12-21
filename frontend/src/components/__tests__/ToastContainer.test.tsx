import { render, screen, fireEvent, act } from '@testing-library/react';
import '@testing-library/jest-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToastContainer } from '../ToastContainer';
import { ToastProvider } from '../../context/ToastContext';
import { useToast } from '../../context/ToastContextValue';

function Harness() {
  const { addToast } = useToast();
  return (
    <>
      <button onClick={() => addToast({ type: 'success', message: 'Saved ok' })}>add-success</button>
      <button onClick={() => addToast({ type: 'error', message: 'Failed hard' })}>add-error</button>
      <button
        onClick={() =>
          addToast({
            type: 'pending',
            message: 'Waiting on chain',
            explorerUrl: 'https://stellar.expert/explorer/testnet/tx/abc',
          })
        }
      >
        add-pending
      </button>
    </>
  );
}

function renderContainer() {
  return render(
    <ToastProvider>
      <Harness />
      <ToastContainer />
    </ToastProvider>,
  );
}

describe('ToastContainer', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders nothing when there are no toasts', () => {
    const { container } = renderContainer();
    expect(container.querySelector('[role="region"]')).toBeNull();
  });

  it('renders error toasts as alerts and success toasts as status', () => {
    renderContainer();
    fireEvent.click(screen.getByText('add-error'));
    fireEvent.click(screen.getByText('add-success'));

    expect(screen.getByRole('alert')).toHaveTextContent('Failed hard');
    expect(screen.getByRole('status')).toHaveTextContent('Saved ok');
  });

  it('shows an explorer link for transaction toasts', () => {
    renderContainer();
    fireEvent.click(screen.getByText('add-pending'));

    const link = screen.getByRole('link', { name: /View on Stellar Explorer/ });
    expect(link).toHaveAttribute('href', 'https://stellar.expert/explorer/testnet/tx/abc');
    expect(link).toHaveAttribute('target', '_blank');
  });

  it('removes a toast when its dismiss button is clicked', () => {
    renderContainer();
    fireEvent.click(screen.getByText('add-error'));
    expect(screen.getByText('Failed hard')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notification' }));

    expect(screen.queryByText('Failed hard')).not.toBeInTheDocument();
  });

  it('auto-dismisses success toasts after 5 seconds', () => {
    vi.useFakeTimers();
    renderContainer();
    fireEvent.click(screen.getByText('add-success'));
    expect(screen.getByText('Saved ok')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(5000);
    });

    expect(screen.queryByText('Saved ok')).not.toBeInTheDocument();
  });

  it('keeps error and pending toasts until they are dismissed', () => {
    vi.useFakeTimers();
    renderContainer();
    fireEvent.click(screen.getByText('add-error'));
    fireEvent.click(screen.getByText('add-pending'));

    act(() => {
      vi.advanceTimersByTime(10000);
    });

    expect(screen.getByText('Failed hard')).toBeInTheDocument();
    expect(screen.getByText('Waiting on chain')).toBeInTheDocument();
  });
});
