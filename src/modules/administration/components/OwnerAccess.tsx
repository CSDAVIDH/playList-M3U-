'use client';

import type { FormEvent, ReactNode } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';

type Props = { children: ReactNode };
type AccessState = 'checking' | 'unconfigured' | 'signed-out' | 'authenticated' | 'unavailable';
type SessionResponse = { configured?: boolean; authenticated?: boolean; error?: string };

export default function OwnerAccess({ children }: Props) {
  const [state, setState] = useState<AccessState>('checking');
  const [code, setCode] = useState('');
  const [showCode, setShowCode] = useState(false);
  const [blockedUntil, setBlockedUntil] = useState(0);
  const [now, setNow] = useState(0);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const announcedSession = useRef(false);

  const announceSession = useCallback((authenticated: boolean) => {
    if (announcedSession.current === authenticated) return;
    announcedSession.current = authenticated;
    window.dispatchEvent(new CustomEvent('m3ua:admin-session-changed', { detail: authenticated }));
  }, []);

  useEffect(() => () => announceSession(false), [announceSession]);

  const refreshSession = useCallback(async () => {
    try {
      const response = await fetch('/api/admin/session', { cache: 'no-store' });
      const body: SessionResponse = await response.json();
      if (!response.ok) throw new Error(body.error || 'No se pudo consultar la sesión.');
      if (typeof body.configured !== 'boolean' || typeof body.authenticated !== 'boolean') {
        throw new Error('Respuesta inválida del servidor.');
      }
      setState(!body.configured ? 'unconfigured' : body.authenticated ? 'authenticated' : 'signed-out');
      announceSession(body.configured && body.authenticated);
    } catch {
      setState('unavailable');
      announceSession(false);
      setError('No se pudo verificar el acceso. Comprueba la conexión e inténtalo de nuevo.');
    }
  }, [announceSession]);

  useEffect(() => {
    void refreshSession();
    const timer = window.setInterval(() => void refreshSession(), 60_000);
    window.addEventListener('focus', refreshSession);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refreshSession);
    };
  }, [refreshSession]);

  useEffect(() => {
    if (!blockedUntil) return;
    const timer = window.setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= blockedUntil) {
        setBlockedUntil(0);
        setError('');
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [blockedUntil]);

  const login = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitting(true);
    setError('');
    try {
      const response = await fetch('/api/admin/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      });
      const body: SessionResponse = await response.json();
      if (!response.ok) {
        if (response.status === 503) setState('unavailable');
        if (response.status === 429) {
          const current = Date.now();
          setNow(current);
          setBlockedUntil(current + 60_000);
        }
        throw new Error(body.error || 'No se pudo iniciar sesión.');
      }
      if (body.authenticated !== true) throw new Error('El servidor no confirmó la sesión.');
      setState('authenticated');
      announceSession(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'No se pudo iniciar sesión.');
    } finally {
      setCode('');
      setSubmitting(false);
    }
  };

  const logout = async () => {
    setSubmitting(true);
    setError('');
    try {
      const response = await fetch('/api/admin/session', { method: 'DELETE' });
      const body: SessionResponse = await response.json();
      if (!response.ok || body.authenticated !== false) {
        throw new Error(body.error || 'No se pudo cerrar sesión.');
      }
      setCode('');
      setShowCode(false);
      setState('signed-out');
      announceSession(false);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'No se pudo cerrar sesión.');
    } finally {
      setSubmitting(false);
    }
  };

  if (state === 'checking') {
    return <p className="owner-access-message" role="status">Comprobando acceso administrativo...</p>;
  }
  if (state === 'unconfigured') {
    return <p className="owner-access-message" role="status">El acceso administrativo no está configurado en este servidor.</p>;
  }
  if (state === 'unavailable') {
    return (
      <section className="owner-access-card" aria-labelledby="owner-access-title">
        <h2 id="owner-access-title">Acceso del propietario</h2>
        <p className="catalog-error" role="alert">{error}</p>
        <button type="button" onClick={() => void refreshSession()}>Reintentar</button>
      </section>
    );
  }
  if (state === 'signed-out') {
    return (
      <section className="owner-access-card" aria-labelledby="owner-access-title">
        <p className="section-kicker">ÁREA PRIVADA</p>
        <h2 id="owner-access-title">Acceso del propietario</h2>
        <p>Inicia sesión para administrar las fuentes y catálogos. La navegación pública no requiere cuenta.</p>
        <form className="owner-login-form" onSubmit={event => void login(event)}>
          <label>Código de acceso
            <input name="code" type={showCode ? 'text' : 'password'} autoComplete="off" value={code}
              onChange={event => setCode(event.target.value)} required minLength={8} maxLength={128} pattern="[A-Za-z0-9]+" />
          </label>
          <button type="button" className="owner-code-toggle" aria-pressed={showCode}
            onClick={() => setShowCode(value => !value)}>{showCode ? 'Ocultar código' : 'Mostrar código'}</button>
          <button type="submit" disabled={submitting || blockedUntil > now}>{submitting ? 'Entrando...' : 'Entrar'}</button>
        </form>
        {blockedUntil > now
          ? <p className="catalog-error" role="alert">Acceso bloqueado temporalmente. Vuelve a intentarlo en {Math.ceil((blockedUntil - now) / 1000)} s.</p>
          : error && <p className="catalog-error" role="alert">{error}</p>}
      </section>
    );
  }

  return (
    <>
      <div className="owner-session-bar">
        <p role="status">Sesión del propietario activa</p>
        <button type="button" onClick={() => void logout()} disabled={submitting}>
          {submitting ? 'Cerrando sesión...' : 'Cerrar sesión'}
        </button>
      </div>
      {error && <p className="catalog-error" role="alert">{error}</p>}
      {children}
    </>
  );
}
