'use client';

import { useEffect } from 'react';
import { websocket } from './api';

export function studioCaptureChanged() {
  window.dispatchEvent(new Event('mymio:studio:replay-saved'));
}

export const studioRecordingStatusEvent = 'mymio:studio:recording-status';

export function useStudioCaptureEvents() {
  useEffect(() => {
    let socket: WebSocket;
    let disposed = false;
    let retry: ReturnType<typeof setTimeout>;
    let delay = 1000;

    function connect() {
      if (disposed) return;
      const connection = new WebSocket(websocket('/ws/events'));
      socket = connection;
      connection.onmessage = event => {
        if (disposed) return;
        let frame: {type?: string; library_updated?: boolean} | null;
        try {
          frame = JSON.parse(event.data);
        } catch {
          return;
        }
        const type = frame?.type;
        if (type === 'connected') delay = 1000;
        if (type === 'studio_recordings_changed' && frame?.library_updated === false) {
          window.dispatchEvent(new Event(studioRecordingStatusEvent));
        } else if (type === 'connected' || type === 'studio_replays_changed' || type === 'studio_recordings_changed') {
          studioCaptureChanged();
        }
      };
      connection.onclose = () => {
        if (disposed) return;
        retry = setTimeout(connect, delay);
        delay = Math.min(delay * 2, 15_000);
      };
    }

    connect();
    return () => {
      disposed = true;
      clearTimeout(retry);
      socket?.close();
    };
  }, []);
}
