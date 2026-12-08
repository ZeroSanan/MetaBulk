import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import { api, get, post } from '../api';
import { useAuth } from '../auth';
import { useRealtimeListener } from '../realtime';
import { contactName, formatBytes, formatTime, initials } from '../lib';
import type { ConversationSummary, Message, PhoneNumber, TemplateValues } from '../types';
import Modal from '../components/Modal';
import TemplateSendForm from '../components/TemplateSendForm';
import WaText from '../components/WaText';

type View = 'all' | 'mine' | 'unassigned' | 'unread';

export default function Inbox() {
  const { conversationId } = useParams();
  const navigate = useNavigate();
  const [numberFilter, setNumberFilter] = useState<string>(() => localStorage.getItem('inbox.number') ?? '');
  const [view, setView] = useState<View>('all');
  const [search, setSearch] = useState('');
  const [debounced, setDebounced] = useState('');
  const [showNew, setShowNew] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(search), 300);
    return () => clearTimeout(t);
  }, [search]);
  useEffect(() => localStorage.setItem('inbox.number', numberFilter), [numberFilter]);

  const numbers = useQuery({ queryKey: ['numbers'], queryFn: () => get<PhoneNumber[]>('/api/numbers') });

  const list = useInfiniteQuery({
    queryKey: ['conversations', numberFilter, view, debounced],
    initialPageParam: '' as string,
    queryFn: ({ pageParam }) => {
      const p = new URLSearchParams({ view, limit: '40' });
      if (numberFilter) p.set('phoneNumberId', numberFilter);
      if (debounced) p.set('search', debounced);
      if (pageParam) p.set('cursor', pageParam);
      return get<{ items: ConversationSummary[]; nextCursor: string | null }>(`/api/conversations?${p}`);
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const conversations = useMemo(() => list.data?.pages.flatMap((p) => p.items) ?? [], [list.data]);

  return (
    <div className="inbox">
      <aside className="chat-list">
        <div className="chat-list-head">
          <select value={numberFilter} onChange={(e) => setNumberFilter(e.target.value)} aria-label="Filter by number">
            <option value="">All numbers</option>
            {numbers.data?.map((n) => (
              <option key={n.id} value={n.id}>
                {n.label || n.verifiedName || 'Number'} · {n.displayNumber} {n.unread ? `(${n.unread})` : ''}
              </option>
            ))}
          </select>
          <button className="primary small" onClick={() => setShowNew(true)} title="Start a new conversation with a template">
            + New
          </button>
        </div>
        <input className="search" placeholder="Search name or number" value={search} onChange={(e) => setSearch(e.target.value)} />
        <div className="tabs">
          {(['all', 'mine', 'unassigned', 'unread'] as View[]).map((v) => (
            <button key={v} className={view === v ? 'active' : ''} onClick={() => setView(v)}>
              {v[0].toUpperCase() + v.slice(1)}
            </button>
          ))}
        </div>
        <div className="chat-items">
          {list.isLoading && <p className="muted pad">Loading…</p>}
          {!list.isLoading && conversations.length === 0 && <p className="muted pad">No conversations yet.</p>}
          {conversations.map((c) => {
            const name = contactName(c.contact);
            return (
              <button key={c.id} className={`chat-item ${c.id === conversationId ? 'selected' : ''}`} onClick={() => navigate(`/inbox/${c.id}`)}>
                <div className="avatar">{initials(name)}</div>
                <div className="chat-item-main">
                  <div className="row">
                    <span className="name">{name}</span>
                    <span className={`time ${c.unreadCount ? 'unread' : ''}`}>{formatTime(c.lastMessageAt)}</span>
                  </div>
                  <div className="row">
                    <span className="preview">{c.lastMessagePreview}</span>
                    {c.unreadCount > 0 && <span className="badge">{c.unreadCount}</span>}
                  </div>
                  <div className="row meta">
                    <span className="chip">via {c.phoneNumber.label || c.phoneNumber.displayNumber}</span>
                    {c.assignedTo && <span className="chip">@{c.assignedTo.name}</span>}
                  </div>
                </div>
              </button>
            );
          })}
          {list.hasNextPage && (
            <button className="link pad" onClick={() => list.fetchNextPage()} disabled={list.isFetchingNextPage}>
              Load more
            </button>
          )}
        </div>
      </aside>
      <section className="chat-pane">
        {conversationId ? <ChatThread key={conversationId} conversationId={conversationId} /> : <div className="empty-chat">Select a conversation</div>}
      </section>
      {showNew && <NewConversationModal numbers={numbers.data ?? []} onClose={() => setShowNew(false)} onStarted={(id) => navigate(`/inbox/${id}`)} />}
    </div>
  );
}

// ───────────────────────── Thread ─────────────────────────

function ChatThread({ conversationId }: { conversationId: string }) {
  const qc = useQueryClient();
  const { user } = useAuth();
  const convo = useQuery({ queryKey: ['conversation', conversationId], queryFn: () => get<ConversationSummary>(`/api/conversations/${conversationId}`) });
  const agents = useQuery({ queryKey: ['agents'], queryFn: () => get<{ id: string; name: string }[]>('/api/users/agents'), staleTime: 60_000 });
  const [older, setOlder] = useState<Message[]>([]);
  const [hasMoreOlder, setHasMoreOlder] = useState(false);
  const messages = useQuery({
    queryKey: ['messages', conversationId],
    queryFn: () => get<{ items: Message[]; hasMore: boolean }>(`/api/conversations/${conversationId}/messages?limit=50`),
  });
  const [showTemplate, setShowTemplate] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);

  useEffect(() => {
    if (messages.data && older.length === 0) setHasMoreOlder(messages.data.hasMore);
  }, [messages.data, older.length]);

  const all = useMemo(() => {
    const seen = new Set<string>();
    return [...older, ...(messages.data?.items ?? [])].filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)));
  }, [older, messages.data]);

  // Mark as read when opened and whenever a new inbound message arrives while open.
  const unread = convo.data?.unreadCount ?? 0;
  useEffect(() => {
    if (unread > 0 && document.visibilityState === 'visible') {
      post(`/api/conversations/${conversationId}/read`).then(() => qc.invalidateQueries({ queryKey: ['numbers'] }));
    }
  }, [unread, conversationId, qc]);

  useRealtimeListener(
    useCallback(
      (type: string, data: any) => {
        if (type === 'message.new' && data.conversationId === conversationId) stickToBottom.current = true;
      },
      [conversationId],
    ),
  );

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [all.length]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  const loadOlder = async () => {
    const first = all[0];
    if (!first) return;
    const el = scrollRef.current;
    const prevHeight = el?.scrollHeight ?? 0;
    const r = await get<{ items: Message[]; hasMore: boolean }>(`/api/conversations/${conversationId}/messages?limit=50&before=${first.id}`);
    stickToBottom.current = false;
    setOlder((o) => [...r.items, ...o]);
    setHasMoreOlder(r.hasMore);
    requestAnimationFrame(() => {
      if (el) el.scrollTop = el.scrollHeight - prevHeight;
    });
  };

  const assign = useMutation({
    mutationFn: (userId: string | null) => post(`/api/conversations/${conversationId}/assign`, { userId }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['conversation', conversationId] });
      qc.invalidateQueries({ queryKey: ['conversations'] });
    },
  });

  const sendTemplate = useMutation({
    mutationFn: ({ templateId, values }: { templateId: string; values: TemplateValues }) =>
      post(`/api/conversations/${conversationId}/messages`, { type: 'template', templateId, values }),
    onSuccess: () => {
      setShowTemplate(false);
      stickToBottom.current = true;
      qc.invalidateQueries({ queryKey: ['messages', conversationId] });
    },
  });

  const c = convo.data;
  if (!c) return <div className="empty-chat">{convo.isError ? 'Conversation not found' : 'Loading…'}</div>;
  const name = contactName(c.contact);

  return (
    <>
      <header className="chat-head">
        <div className="avatar">{initials(name)}</div>
        <div className="chat-head-main">
          <div className="name">{name}</div>
          <div className="muted small">
            {c.contact.phone} · via {c.phoneNumber.label || c.phoneNumber.verifiedName || ''} {c.phoneNumber.displayNumber}
            {c.contact.optInStatus === 'OPTED_OUT' && <span className="chip danger">opted out</span>}
          </div>
        </div>
        <WindowBadge expiresAt={c.windowExpiresAt} open={c.windowOpen} />
        <select
          value={c.assignedTo?.id ?? ''}
          onChange={(e) => assign.mutate(e.target.value || null)}
          aria-label="Assign conversation"
          className="assign"
        >
          <option value="">Unassigned</option>
          {user && <option value={user.id}>Me ({user.name})</option>}
          {agents.data?.filter((a) => a.id !== user?.id).map((a) => (
            <option key={a.id} value={a.id}>{a.name}</option>
          ))}
        </select>
      </header>

      <div className="messages" ref={scrollRef} onScroll={onScroll}>
        {hasMoreOlder && (
          <div className="center">
            <button className="link" onClick={loadOlder}>Load older messages</button>
          </div>
        )}
        {all.map((m, i) => {
          const day = new Date(m.timestamp).toDateString();
          const showDay = i === 0 || new Date(all[i - 1].timestamp).toDateString() !== day;
          return (
            <div key={m.id}>
              {showDay && <div className="day-sep"><span>{new Date(m.timestamp).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'short', year: 'numeric' })}</span></div>}
              <MessageBubble m={m} />
            </div>
          );
        })}
      </div>

      <Composer
        conversationId={conversationId}
        windowOpen={c.windowOpen}
        onTemplate={() => setShowTemplate(true)}
        onSent={() => {
          stickToBottom.current = true;
        }}
      />

      {showTemplate && (
        <Modal title={`Send template via ${c.phoneNumber.displayNumber}`} onClose={() => setShowTemplate(false)} wide>
          {sendTemplate.error && <div className="error">{(sendTemplate.error as Error).message}</div>}
          <TemplateSendForm
            busy={sendTemplate.isPending}
            defaults={{ '1': name, name, first_name: name.split(' ')[0] }}
            onSubmit={(templateId, values) => sendTemplate.mutate({ templateId, values })}
          />
        </Modal>
      )}
    </>
  );
}

function WindowBadge({ open, expiresAt }: { open: boolean; expiresAt: string | null }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((x) => x + 1), 60_000);
    return () => clearInterval(t);
  }, []);
  if (!open || !expiresAt) return <span className="chip warn" title="Customer hasn't written in 24h: only templates can be sent">Window closed</span>;
  const ms = new Date(expiresAt).getTime() - Date.now();
  if (ms <= 0) return <span className="chip warn">Window closed</span>;
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  return <span className="chip ok" title="24-hour customer service window">{h}h {m}m left</span>;
}

function StatusTicks({ status, error }: { status: Message['status']; error?: string | null }) {
  switch (status) {
    case 'QUEUED':
      return <span className="ticks" title="Sending">🕓</span>;
    case 'SENT':
      return <span className="ticks" title="Sent">✓</span>;
    case 'DELIVERED':
      return <span className="ticks" title="Delivered">✓✓</span>;
    case 'READ':
      return <span className="ticks read" title="Read">✓✓</span>;
    case 'FAILED':
      return <span className="ticks failed" title={error ?? 'Failed'}>⚠</span>;
    default:
      return null;
  }
}

function MediaView({ m }: { m: Message }) {
  const media = m.media!;
  if (!media.ready) return <div className="media-pending">{media.error ? `⚠ Media unavailable: ${media.error}` : 'Downloading media…'}</div>;
  const src = `/api/media/${media.id}`;
  if (m.type === 'image' || m.type === 'sticker') {
    return (
      <a href={src} target="_blank" rel="noreferrer">
        <img className={m.type === 'sticker' ? 'sticker' : 'media-img'} src={src} alt={m.body ?? 'image'} loading="lazy" />
      </a>
    );
  }
  if (m.type === 'audio') return <audio controls preload="none" src={src} />;
  if (m.type === 'video') return <video controls preload="metadata" src={src} className="media-img" />;
  return (
    <a className="doc" href={`${src}?download=1`}>
      📄 <span>{media.fileName ?? 'Document'}</span> <span className="muted small">{formatBytes(media.sizeBytes)}</span>
    </a>
  );
}

function MessageBubble({ m }: { m: Message }) {
  const out = m.direction === 'OUTBOUND';
  const time = new Date(m.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (m.type === 'reaction') {
    return <div className={`reaction ${out ? 'out' : 'in'}`}>reacted {m.body || '(removed)'}</div>;
  }
  const showBody = m.body && !(m.type === 'document' && m.media?.fileName === m.body);
  return (
    <div className={`bubble-row ${out ? 'out' : 'in'}`}>
      <div className={`bubble ${out ? 'out' : 'in'} ${m.status === 'FAILED' ? 'failed' : ''}`}>
        {m.type === 'template' && <div className="bubble-tag">Template · {m.payload?.template?.name}</div>}
        {m.campaignId && <div className="bubble-tag">Campaign</div>}
        {m.media && <MediaView m={m} />}
        {m.type === 'location' && m.payload && (
          <a href={`https://maps.google.com/?q=${m.payload.latitude},${m.payload.longitude}`} target="_blank" rel="noreferrer">📍 Open map</a>
        )}
        {m.type === 'unsupported' && <em className="muted">Unsupported message type</em>}
        {showBody && <div className="bubble-text"><WaText text={m.body!} /></div>}
        <div className="bubble-meta">
          {out && m.sentBy && <span className="muted">{m.sentBy.name} · </span>}
          {time} {out && <StatusTicks status={m.status} error={m.errorMessage} />}
        </div>
        {m.status === 'FAILED' && m.errorMessage && <div className="bubble-error">{m.errorCode ? `${m.errorCode}: ` : ''}{m.errorMessage}</div>}
      </div>
    </div>
  );
}

// ───────────────────────── Composer ─────────────────────────

function Composer({ conversationId, windowOpen, onTemplate, onSent }: { conversationId: string; windowOpen: boolean; onTemplate: () => void; onSent: () => void }) {
  const qc = useQueryClient();
  const [text, setText] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const send = async () => {
    if (busy || (!text.trim() && !file)) return;
    setBusy(true);
    setError(null);
    try {
      if (file) {
        const form = new FormData();
        form.append('file', file);
        const media = await api<{ id: string }>('/api/media', { method: 'POST', form });
        await post(`/api/conversations/${conversationId}/messages`, { type: 'media', mediaId: media.id, caption: text.trim() || undefined });
      } else {
        await post(`/api/conversations/${conversationId}/messages`, { type: 'text', text });
      }
      setText('');
      setFile(null);
      if (fileRef.current) fileRef.current.value = '';
      onSent();
      qc.invalidateQueries({ queryKey: ['messages', conversationId] });
    } catch (err) {
      setError((err as Error).message);
      qc.invalidateQueries({ queryKey: ['messages', conversationId] });
    } finally {
      setBusy(false);
    }
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  };

  if (!windowOpen) {
    return (
      <div className="composer closed">
        <span>The 24-hour window is closed. You can only send an approved template.</span>
        <button className="primary" onClick={onTemplate}>Send template</button>
      </div>
    );
  }

  return (
    <div className="composer-wrap">
      {error && <div className="error composer-error">{error}</div>}
      {file && (
        <div className="attachment">
          📎 {file.name} <span className="muted small">{formatBytes(file.size)}</span>
          <button className="link" onClick={() => { setFile(null); if (fileRef.current) fileRef.current.value = ''; }}>remove</button>
        </div>
      )}
      <div className="composer">
        <button className="icon" title="Attach image, document or audio" onClick={() => fileRef.current?.click()}>📎</button>
        <input
          ref={fileRef}
          type="file"
          hidden
          accept="image/jpeg,image/png,audio/*,video/mp4,video/3gpp,application/pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csv,.zip"
          onChange={(e) => setFile(e.target.files?.[0] ?? null)}
        />
        <button className="icon" title="Send template" onClick={onTemplate}>📋</button>
        <textarea
          rows={1}
          placeholder={file ? 'Add a caption (optional)' : 'Type a message'}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKey}
        />
        <button className="primary" onClick={send} disabled={busy || (!text.trim() && !file)}>
          {busy ? '…' : 'Send'}
        </button>
      </div>
    </div>
  );
}

// ───────────────────────── New conversation ─────────────────────────

function NewConversationModal({ numbers, onClose, onStarted }: { numbers: PhoneNumber[]; onClose: () => void; onStarted: (id: string) => void }) {
  const active = numbers.filter((n) => n.active);
  const [phone, setPhone] = useState('');
  const [name, setName] = useState('');
  const [sender, setSender] = useState(active[0]?.id ?? '');
  const start = useMutation({
    mutationFn: ({ templateId, values }: { templateId: string; values: TemplateValues }) =>
      post<{ conversationId: string }>('/api/conversations/start', { phone, name: name || undefined, phoneNumberId: sender, templateId, values }),
    onSuccess: (r) => {
      onStarted(r.conversationId);
      onClose();
    },
  });
  return (
    <Modal title="New conversation" onClose={onClose} wide>
      <p className="muted small">Business-initiated conversations must start with an approved template.</p>
      <div className="grid2">
        <label>Customer phone (international)<input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+14155550123" /></label>
        <label>Name (optional)<input value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label>
          Send from
          <select value={sender} onChange={(e) => setSender(e.target.value)}>
            {active.map((n) => (
              <option key={n.id} value={n.id}>{n.label || n.verifiedName} · {n.displayNumber}</option>
            ))}
          </select>
        </label>
      </div>
      {start.error && <div className="error">{(start.error as Error).message}</div>}
      <TemplateSendForm busy={start.isPending} defaults={{ '1': name, name }} onSubmit={(templateId, values) => start.mutate({ templateId, values })} />
    </Modal>
  );
}
