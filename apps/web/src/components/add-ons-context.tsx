'use client';

import {createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode} from 'react';
import {api} from '@/lib/api';
import {canOpenAddOn, type Extension} from '@/lib/add-ons';
import {pollWhileVisible} from '@/lib/visible-polling';

type Catalog = {
  extensions: Extension[] | null;
  loadError: string;
  refresh: () => Promise<void>;
  markInstalling: (id: string) => void;
};

const AddOns = createContext<Catalog | null>(null);

export function AddOnsProvider({children}: {children: ReactNode}) {
  const [extensions, setExtensions] = useState<Extension[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const request = useRef<AbortController | null>(null);

  const refresh = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const timer = window.setTimeout(() => {
      if (request.current === controller) setLoadError('Mymio took too long to load your add-ons. Try again.');
      controller.abort();
    }, 6500);
    try {
      const catalog = await api<{extensions: Extension[]}>('/api/extensions', {signal: controller.signal});
      if (controller.signal.aborted) return;
      if (!Array.isArray(catalog.extensions)) throw new Error('Mymio returned an incomplete add-ons list.');
      setExtensions(catalog.extensions.filter(extension=>!['launchpad','trivioza'].includes(extension.id)));
      setLoadError('');
    } catch (error) {
      if (controller.signal.aborted) return;
      const unavailable = error instanceof Error && 'status' in error && error.status === 404;
      setLoadError(unavailable
        ? 'The running Mymio service could not open the add-ons catalog. Reopen Mymio and try again.'
        : error instanceof Error ? error.message : 'Could not load your add-ons.');
    } finally {
      window.clearTimeout(timer);
      if (request.current === controller) request.current = null;
    }
  }, []);

  const markInstalling = useCallback((id: string) => {
    setExtensions(current => current?.map(extension => extension.id === id
      ? {...extension, open_available: canOpenAddOn(extension), status: 'installing', message: null, installation: null}
      : extension) ?? null);
  }, []);

  useEffect(() => {
    void refresh();
    return () => request.current?.abort();
  }, [refresh]);

  const installing = extensions?.some(extension => extension.status === 'installing') ?? false;
  useEffect(() => {
    const refreshIfIdle = () => {
      if (!request.current && document.visibilityState === 'visible') void refresh();
    };
    const stop = pollWhileVisible(refreshIfIdle, installing ? 1500 : 30000, {immediate: false});
    window.addEventListener('focus', refreshIfIdle);
    return () => {
      stop();
      window.removeEventListener('focus', refreshIfIdle);
    };
  }, [installing, refresh]);

  return <AddOns.Provider value={{extensions, loadError, refresh, markInstalling}}>{children}</AddOns.Provider>;
}

export function useAddOns() {
  const catalog = useContext(AddOns);
  if (!catalog) throw new Error('Add-ons need the Mymio workspace.');
  return catalog;
}
