import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';

type Listener = (type: string, data: any) => void;
const listeners = new Set<Listener>();

/** Subscribe to raw SSE events (e.g. to react to a new message in the open chat). */
export function useRealtimeListener(fn: Listener) {
  useEffect(() => {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }, [fn]);
}

/** Opens one EventSource for the app and invalidates React Query caches on events. */
export function useRealtime(enabled: boolean) {
  const qc = useQueryClient();
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    if (!enabled) return;
    let es: EventSource | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let pendingCampaigns = new Set<string>();
    let campaignTimer: ReturnType<typeof setTimeout> | null = null;

    const handle = (type: string) => (ev: MessageEvent) => {
      const data = JSON.parse(ev.data || '{}');
      listeners.forEach((l) => l(type, data));
      if (type === 'message.new' || type === 'message.status') {
        qc.invalidateQueries({ queryKey: ['messages', data.conversationId] });
      }
      if (type === 'message.new' || type === 'conversation.updated') {
        qc.invalidateQueries({ queryKey: ['conversations'] });
        qc.invalidateQueries({ queryKey: ['conversation', data.conversationId] });
        qc.invalidateQueries({ queryKey: ['numbers'] });
      }
      if (type === 'campaign.stats') {
        // Statuses can arrive in bursts during a campaign: batch refreshes.
        pendingCampaigns.add(data.campaignId);
        campaignTimer ??= setTimeout(() => {
          pendingCampaigns.forEach((id) => qc.invalidateQueries({ queryKey: ['campaign', id] }));
          qc.invalidateQueries({ queryKey: ['campaigns'] });
          pendingCampaigns = new Set();
          campaignTimer = null;
        }, 1500);
      }
    };

    const connect = () => {
      es = new EventSource('/api/events', { withCredentials: true });
      es.addEventListener('ready', () => setConnected(true));
      for (const t of ['message.new', 'message.status', 'conversation.updated', 'campaign.stats']) es.addEventListener(t, handle(t));
      es.onerror = () => {
        setConnected(false);
        // EventSource auto-reconnects; if the server closed it hard, recreate after a pause.
        if (es?.readyState === EventSource.CLOSED) {
          es.close();
          timer = setTimeout(connect, 5000);
        }
      };
    };
    connect();
    return () => {
      es?.close();
      if (timer) clearTimeout(timer);
      if (campaignTimer) clearTimeout(campaignTimer);
    };
  }, [enabled, qc]);

  return connected;
}
