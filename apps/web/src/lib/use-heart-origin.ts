'use client';

import { useSyncExternalStore } from 'react';
import { API, heartOrigin } from './api';

const subscribe = () => () => {};
const serverOrigin = () => API;

export function useHeartOrigin() {
  return useSyncExternalStore(subscribe, heartOrigin, serverOrigin);
}
