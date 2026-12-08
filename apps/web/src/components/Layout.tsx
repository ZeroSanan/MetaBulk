import { NavLink, Outlet } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useAuth } from '../auth';
import { useRealtime } from '../realtime';
import { get } from '../api';
import type { PhoneNumber } from '../types';

export default function Layout() {
  const { user, logout } = useAuth();
  const connected = useRealtime(!!user);
  const numbers = useQuery({ queryKey: ['numbers'], queryFn: () => get<PhoneNumber[]>('/api/numbers') });
  const unread = (numbers.data ?? []).reduce((s, n) => s + n.unread, 0);

  return (
    <div className="app">
      <nav className="sidebar">
        <div className="brand">MetaBulk</div>
        <NavLink to="/inbox">
          Inbox {unread > 0 && <span className="badge">{unread}</span>}
        </NavLink>
        <NavLink to="/contacts">Contacts</NavLink>
        <NavLink to="/templates">Templates</NavLink>
        <NavLink to="/campaigns">Campaigns</NavLink>
        {user?.role === 'ADMIN' && <NavLink to="/settings">Settings</NavLink>}
        <div className="spacer" />
        <div className="me">
          <span className={`dot ${connected ? 'on' : 'off'}`} title={connected ? 'Live updates connected' : 'Reconnecting…'} />
          <NavLink to="/account" className="me-name">{user?.name}</NavLink>
          <span className="muted small">{user?.role.toLowerCase()}</span>
          <button className="link" onClick={logout}>Log out</button>
        </div>
      </nav>
      <main className="content">
        <Outlet />
      </main>
    </div>
  );
}
