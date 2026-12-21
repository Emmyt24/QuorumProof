import { useCallback, useEffect, useRef, useState } from 'react';

export interface ServiceWorkerState {
  /** True when the browser reports network access. */
  isOnline: boolean;
  /** A new build has been installed and is waiting to take over. */
  updateAvailable: boolean;
  /** The new build has taken control of this page. */
  updateApplied: boolean;
  /** Ask the waiting service worker to activate. */
  applyUpdate: () => void;
}

/**
 * Registers the QuorumProof service worker, tracks online/offline state and
 * reports when a new build is ready to be applied.
 */
export function useServiceWorker(): ServiceWorkerState {
  const [isOnline, setIsOnline] = useState(navigator.onLine);
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const [updateApplied, setUpdateApplied] = useState(false);
  const registrationRef = useRef<ServiceWorkerRegistration | null>(null);

  useEffect(() => {
    const cleanups: Array<() => void> = [];
    let active = true;

    if ('serviceWorker' in navigator) {
      const container = navigator.serviceWorker;
      const hadController = container.controller !== null;

      container
        .register('/sw.js', { scope: '/' })
        .then((registration) => {
          if (!active) return;
          registrationRef.current = registration;

          // A worker already waiting from an earlier visit is an update.
          if (registration.waiting && hadController) {
            setUpdateAvailable(true);
          }

          const onUpdateFound = () => {
            const installing = registration.installing;
            if (!installing) return;
            const onStateChange = () => {
              if (installing.state === 'installed' && container.controller) {
                setUpdateAvailable(true);
              }
            };
            installing.addEventListener('statechange', onStateChange);
            cleanups.push(() => installing.removeEventListener('statechange', onStateChange));
          };
          registration.addEventListener('updatefound', onUpdateFound);
          cleanups.push(() => registration.removeEventListener('updatefound', onUpdateFound));
        })
        .catch((err) => console.warn('[SW] Registration failed:', err));

      const onControllerChange = () => setUpdateApplied(true);
      container.addEventListener('controllerchange', onControllerChange);
      cleanups.push(() => container.removeEventListener('controllerchange', onControllerChange));
    }

    const handleOnline  = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);

    window.addEventListener('online',  handleOnline);
    window.addEventListener('offline', handleOffline);
    cleanups.push(() => {
      window.removeEventListener('online',  handleOnline);
      window.removeEventListener('offline', handleOffline);
    });

    return () => {
      active = false;
      cleanups.forEach((cleanup) => cleanup());
    };
  }, []);

  const applyUpdate = useCallback(() => {
    registrationRef.current?.waiting?.postMessage({ type: 'SKIP_WAITING' });
  }, []);

  return { isOnline, updateAvailable, updateApplied, applyUpdate };
}
