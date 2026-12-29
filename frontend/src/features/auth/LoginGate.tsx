import React, { useEffect, useState } from 'react';
import { Button } from '../../components/common/Button';
import { Input } from '../../components/common/Input';
import { apiClient, LOGIN_REQUIRED } from '../../services/apiClient';

/** Shows the login page until the server says we are logged in, and again when the login expires. */
export const LoginGate: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [state, setState] = useState<'checking' | 'in' | 'out'>('checking');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const out = () => setState('out');
    window.addEventListener(LOGIN_REQUIRED, out);
    apiClient.get('/auth/me').then(() => setState('in'), e => {
      if (e?.message !== 'Please log in.') setError(e?.message || 'The server could not be reached.');
      setState('out');
    });
    return () => window.removeEventListener(LOGIN_REQUIRED, out);
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await apiClient.post('/auth/login', { password });
      setPassword('');
      setState('in');
    } catch (err: any) {
      setError(err?.message || 'Something went wrong');
    } finally {
      setBusy(false);
    }
  };

  if (state === 'in') return <>{children}</>;
  if (state === 'checking') return null;
  return (
    <main className="min-h-screen flex items-center justify-center bg-slate-50 p-4 font-sans">
      <form onSubmit={submit} className="w-full max-w-sm rounded-2xl border border-slate-200 bg-white p-6 shadow-sm space-y-4">
        <div>
          <p className="font-bold text-slate-900 text-lg">fluid<span className="text-blue-600">.</span>live</p>
          <h1 className="text-sm text-slate-600 mt-1">Log in to the calling agent</h1>
        </div>
        <Input
          label="Team password"
          type="password"
          autoComplete="current-password"
          autoFocus
          required
          value={password}
          onChange={e => setPassword(e.target.value)}
          error={error || undefined}
        />
        <Button type="submit" className="w-full" isLoading={busy} aria-label="Log in">Log in</Button>
      </form>
    </main>
  );
};
