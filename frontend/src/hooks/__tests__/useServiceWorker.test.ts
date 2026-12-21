import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useServiceWorker } from '../useServiceWorker';

type FakeWorker = EventTarget & { state: string; postMessage: ReturnType<typeof vi.fn> };
type FakeRegistration = EventTarget & {
  waiting: FakeWorker | null;
  installing: FakeWorker | null;
};
type FakeContainer = EventTarget & {
  controller: object | null;
  register: ReturnType<typeof vi.fn>;
};

function makeWorker(state = 'installing'): FakeWorker {
  return Object.assign(new EventTarget(), { state, postMessage: vi.fn() }) as FakeWorker;
}

function makeRegistration(overrides: Partial<FakeRegistration> = {}): FakeRegistration {
  return Object.assign(new EventTarget(), { waiting: null, installing: null, ...overrides }) as FakeRegistration;
}

function installServiceWorker(container: FakeContainer) {
  Object.defineProperty(navigator, 'serviceWorker', { value: container, configurable: true });
}

function makeContainer(
  registration: FakeRegistration | Error,
  controller: object | null = null,
): FakeContainer {
  const container = Object.assign(new EventTarget(), {
    controller,
    register: vi.fn(() =>
      registration instanceof Error ? Promise.reject(registration) : Promise.resolve(registration),
    ),
  }) as FakeContainer;
  return container;
}

describe('useServiceWorker', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    delete (navigator as unknown as Record<string, unknown>).serviceWorker;
    vi.restoreAllMocks();
  });

  describe('registration', () => {
    it('registers /sw.js with root scope', async () => {
      const container = makeContainer(makeRegistration());
      installServiceWorker(container);

      renderHook(() => useServiceWorker());

      expect(container.register).toHaveBeenCalledWith('/sw.js', { scope: '/' });
      await waitFor(() => expect(container.register).toHaveBeenCalledTimes(1));
    });

    it('does not throw when registration fails and logs a warning', async () => {
      const failure = new Error('SecurityError: insecure origin');
      installServiceWorker(makeContainer(failure));

      const { result } = renderHook(() => useServiceWorker());

      await waitFor(() =>
        expect(warn).toHaveBeenCalledWith('[SW] Registration failed:', failure),
      );
      expect(result.current.updateAvailable).toBe(false);
      expect(result.current.updateApplied).toBe(false);
    });

    it('does not throw when the browser has no service worker support', () => {
      expect(() => renderHook(() => useServiceWorker())).not.toThrow();
    });
  });

  describe('online / offline', () => {
    it('reports online by default and tracks connectivity changes', () => {
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
      const { result } = renderHook(() => useServiceWorker());

      expect(result.current.isOnline).toBe(true);

      act(() => { window.dispatchEvent(new Event('offline')); });
      expect(result.current.isOnline).toBe(false);

      act(() => { window.dispatchEvent(new Event('online')); });
      expect(result.current.isOnline).toBe(true);
    });
  });

  describe('update-available state', () => {
    it('is not set on a first install with no existing controller', async () => {
      const registration = makeRegistration({ waiting: makeWorker('installed') });
      installServiceWorker(makeContainer(registration, null));

      const { result } = renderHook(() => useServiceWorker());

      await waitFor(() => expect(result.current.updateAvailable).toBe(false));
    });

    it('is set when a worker is already waiting on a page that has a controller', async () => {
      const registration = makeRegistration({ waiting: makeWorker('installed') });
      installServiceWorker(makeContainer(registration, {}));

      const { result } = renderHook(() => useServiceWorker());

      await waitFor(() => expect(result.current.updateAvailable).toBe(true));
      expect(result.current.updateApplied).toBe(false);
    });

    it('is set when a new worker finishes installing during this visit', async () => {
      const registration = makeRegistration();
      const container = makeContainer(registration, {});
      installServiceWorker(container);

      const { result } = renderHook(() => useServiceWorker());
      await waitFor(() => expect(container.register).toHaveBeenCalled());
      await act(async () => {});

      const installing = makeWorker('installing');
      registration.installing = installing;
      act(() => { registration.dispatchEvent(new Event('updatefound')); });

      expect(result.current.updateAvailable).toBe(false);

      installing.state = 'installed';
      act(() => { installing.dispatchEvent(new Event('statechange')); });

      expect(result.current.updateAvailable).toBe(true);
    });

    it('is not set when a new worker installs without an existing controller', async () => {
      const registration = makeRegistration();
      const container = makeContainer(registration, null);
      installServiceWorker(container);

      const { result } = renderHook(() => useServiceWorker());
      await waitFor(() => expect(container.register).toHaveBeenCalled());
      await act(async () => {});

      const installing = makeWorker('installing');
      registration.installing = installing;
      act(() => { registration.dispatchEvent(new Event('updatefound')); });
      installing.state = 'installed';
      act(() => { installing.dispatchEvent(new Event('statechange')); });

      expect(result.current.updateAvailable).toBe(false);
    });
  });

  describe('update-applied state', () => {
    it('asks the waiting worker to skip waiting when the update is applied', async () => {
      const waiting = makeWorker('installed');
      installServiceWorker(makeContainer(makeRegistration({ waiting }), {}));

      const { result } = renderHook(() => useServiceWorker());
      await waitFor(() => expect(result.current.updateAvailable).toBe(true));

      act(() => result.current.applyUpdate());

      expect(waiting.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
    });

    it('is set once the new worker takes control of the page', async () => {
      const container = makeContainer(makeRegistration({ waiting: makeWorker('installed') }), {});
      installServiceWorker(container);

      const { result } = renderHook(() => useServiceWorker());
      await waitFor(() => expect(result.current.updateAvailable).toBe(true));

      act(() => { container.dispatchEvent(new Event('controllerchange')); });

      expect(result.current.updateApplied).toBe(true);
    });

    it('does nothing when applyUpdate is called with no waiting worker', async () => {
      installServiceWorker(makeContainer(makeRegistration(), null));

      const { result } = renderHook(() => useServiceWorker());

      expect(() => act(() => result.current.applyUpdate())).not.toThrow();
      expect(result.current.updateApplied).toBe(false);
    });
  });

  describe('cleanup', () => {
    it('removes the controllerchange listener on unmount', async () => {
      const container = makeContainer(makeRegistration(), {});
      installServiceWorker(container);
      const remove = vi.spyOn(container, 'removeEventListener');

      const { unmount } = renderHook(() => useServiceWorker());
      unmount();

      expect(remove).toHaveBeenCalledWith('controllerchange', expect.any(Function));
    });
  });
});
