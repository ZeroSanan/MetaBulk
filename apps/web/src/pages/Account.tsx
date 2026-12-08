import { useState, type FormEvent } from 'react';
import { post } from '../api';
import { useAuth } from '../auth';

export default function Account() {
  const { user } = useAuth();
  const [cur, setCur] = useState('');
  const [next, setNext] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await post('/api/auth/change-password', { currentPassword: cur, newPassword: next });
      setMsg({ ok: true, text: 'Password changed. Other sessions were signed out.' });
      setCur('');
      setNext('');
    } catch (err) {
      setMsg({ ok: false, text: (err as Error).message });
    }
  };
  return (
    <div className="page">
      <h2>My account</h2>
      <p className="muted">{user?.name} · {user?.email} · {user?.role}</p>
      <form className="card narrow" onSubmit={submit}>
        <h3>Change password</h3>
        <label>Current password<input type="password" value={cur} onChange={(e) => setCur(e.target.value)} required /></label>
        <label>New password<input type="password" value={next} onChange={(e) => setNext(e.target.value)} required minLength={10} /></label>
        <p className="muted small">At least 10 characters with letters and numbers.</p>
        {msg && <div className={msg.ok ? 'success' : 'error'}>{msg.text}</div>}
        <button className="primary">Update password</button>
      </form>
    </div>
  );
}
