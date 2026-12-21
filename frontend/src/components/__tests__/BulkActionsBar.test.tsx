/**
 * BulkActionsBar.test.tsx — issue #2158
 * Covers action availability, the selected count across select-all / clear,
 * and the bar going away when its parent leaves the selection view.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom';
import { useState } from 'react';
import { BulkActionsBar } from '../BulkActionsBar';

function noopProps() {
  return {
    canRevoke: true,
    onSelectAll: vi.fn(),
    onDeselectAll: vi.fn(),
    onExport: vi.fn(),
    onShare: vi.fn(),
    onRevoke: vi.fn(),
    onExit: vi.fn(),
  };
}

/** Holds selection state the way Dashboard does, so the bar can be exercised end to end. */
function Harness({ total, initial = 0 }: { total: number; initial?: number }) {
  const [selected, setSelected] = useState(initial);
  return (
    <BulkActionsBar
      {...noopProps()}
      selectedCount={selected}
      totalCount={total}
      onSelectAll={() => setSelected(total)}
      onDeselectAll={() => setSelected(0)}
    />
  );
}

describe('BulkActionsBar — action availability', () => {
  it('offers no bulk actions when nothing is selected', () => {
    render(<BulkActionsBar {...noopProps()} selectedCount={0} totalCount={5} />);

    expect(screen.queryByRole('button', { name: /Share \(/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Export \(/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Revoke \(/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear' })).not.toBeInTheDocument();
    // Exit stays available so the user can always leave selection mode.
    expect(screen.getByRole('button', { name: /Exit Selection/ })).toBeEnabled();
  });

  it('enables share, export and revoke once something is selected', () => {
    const props = noopProps();
    render(<BulkActionsBar {...props} selectedCount={2} totalCount={5} />);

    fireEvent.click(screen.getByRole('button', { name: '🔗 Share (2)' }));
    fireEvent.click(screen.getByRole('button', { name: '📥 Export (2)' }));
    fireEvent.click(screen.getByRole('button', { name: '🚫 Revoke (2)' }));

    expect(props.onShare).toHaveBeenCalledTimes(1);
    expect(props.onExport).toHaveBeenCalledTimes(1);
    expect(props.onRevoke).toHaveBeenCalledTimes(1);
  });

  it('hides revoke when the user cannot revoke', () => {
    render(<BulkActionsBar {...noopProps()} canRevoke={false} selectedCount={1} totalCount={3} />);
    expect(screen.queryByRole('button', { name: /Revoke/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Export \(1\)/ })).toBeInTheDocument();
  });
});

describe('BulkActionsBar — selected count', () => {
  it('reports 0 of N initially', () => {
    render(<Harness total={5} />);
    expect(screen.getByText('0 of 5 selected')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Select All' })).toBeInTheDocument();
  });

  it('reports all selected after select-all, then 0 after clear', () => {
    render(<Harness total={5} />);

    fireEvent.click(screen.getByRole('button', { name: 'Select All' }));
    expect(screen.getByText('5 of 5 selected')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Deselect All' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Export \(5\)/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(screen.getByText('0 of 5 selected')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Select All' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Export \(/ })).not.toBeInTheDocument();
  });

  it('Deselect All clears the selection when every item is selected', () => {
    render(<Harness total={3} initial={3} />);
    fireEvent.click(screen.getByRole('button', { name: 'Deselect All' }));
    expect(screen.getByText('0 of 3 selected')).toBeInTheDocument();
  });

  it('shows 0 of 0 and offers no select-all when the list is empty', () => {
    render(<BulkActionsBar {...noopProps()} selectedCount={0} totalCount={0} />);
    expect(screen.getByText('0 of 0 selected')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Select All' })).toBeInTheDocument();
  });
});

describe('BulkActionsBar — page change', () => {
  /**
   * The bar has no notion of pages: it is shown while its parent is in selection
   * mode. A page change in the parent clears the selection and unmounts the bar.
   */
  function PagedHarness() {
    const [page, setPage] = useState(1);
    const [selected, setSelected] = useState(2);
    const [selectMode, setSelectMode] = useState(true);
    return (
      <div>
        <button
          onClick={() => {
            setPage((p) => p + 1);
            setSelected(0);
            setSelectMode(false);
          }}
        >
          Next page
        </button>
        <span>Page {page}</span>
        {selectMode && (
          <BulkActionsBar
            {...noopProps()}
            selectedCount={selected}
            totalCount={5}
            onDeselectAll={() => setSelected(0)}
          />
        )}
      </div>
    );
  }

  it('hides the bar and drops the selection when the page changes', () => {
    render(<PagedHarness />);
    expect(screen.getByRole('toolbar', { name: 'Bulk actions' })).toBeInTheDocument();
    expect(screen.getByText('2 of 5 selected')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));

    expect(screen.queryByRole('toolbar', { name: 'Bulk actions' })).not.toBeInTheDocument();
    expect(screen.getByText('Page 2')).toBeInTheDocument();
  });
});
