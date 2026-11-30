// Portal sign-in, sign-up, forgot password and the one-time set-password link (portal.dulcy.io).
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { api, ApiError, type User } from '../api';
import { Button, ErrorBox, Icon, Logo } from '../ui';
import { Done, inputCls } from './kit';

export type AuthMode = 'login' | 'signup' | 'forgot' | 'set-password';
const query = () => new URLSearchParams(window.location.hash.split('?')[1] ?? '');
const setHash = (h: string) => window.history.replaceState(null, '', `#/${h}`);

export default function Auth({ mode: start, onIn }: { mode: AuthMode; onIn: (u: User) => void }) {
  const [mode, setMode] = useState<AuthMode>(start);
  const [cfg, setCfg] = useState<{ google: boolean; portal: boolean; portalUrl?: string }>({ google: false, portal: false });
  const [notice, setNotice] = useState(() => query().get('notice') ?? '');
  // An emailed code is expected: to finish a sign-up ('verify') or to set a new password ('reset').
  const [code, setCode] = useState<{ kind: 'verify' | 'reset'; email: string } | null>(null);
  // Round 2: a sign-up with an email that already has an account goes to Sign in with that email filled in.
  const [prefill, setPrefill] = useState('');
  useEffect(() => { api<{ google: boolean; portal: boolean; portalUrl?: string }>('/auth/config').then(setCfg).catch(() => undefined); }, []);
  const to = (m: AuthMode) => { setMode(m); setNotice(''); setCode(null); setHash(m); };
  const head: Record<AuthMode, [string, string]> = {
    login: ['Sign in to your portal', 'Your campaigns, leads and meetings with Dulcy.'],
    signup: ['Create your portal account', 'Use your work email: we match it to your company.'],
    forgot: ['Forgot your password?', 'We email you a code to set a new one.'],
    'set-password': ['Set your password', 'Choose a password for your Dulcy portal.'],
  };
  return (
    <div className="flex min-h-dvh items-center justify-center px-4 py-10">
      <div className="w-full max-w-sm anim-in">
        <div className="mb-8 text-center">
          <Logo className="mx-auto h-12 w-12" />
          <h1 className="mt-5 text-2xl font-bold tracking-tight">{code ? (code.kind === 'verify' ? 'Check your email' : 'Set a new password') : head[mode][0]}</h1>
          <p className="mt-1.5 text-sm text-muted">{code ? `We sent a 6-digit code to ${code.email}.` : head[mode][1]}</p>
        </div>
        <div className="rounded-2xl border border-line bg-surface p-6 shadow-pop">
          {notice ? <Done title={notice} sub="There is nothing else to do for now." />
            : code ? <CodeForm kind={code.kind} email={code.email} onIn={onIn} onSent={(m) => { setCode(null); setNotice(m); }} />
            : mode === 'login' ? <SignIn key={prefill} start={prefill} onIn={onIn} google={cfg.google && cfg.portal} onForgot={() => to('forgot')} onVerify={(email) => setCode({ kind: 'verify', email })} />
              : mode === 'signup' ? (cfg.portal ? <SignUp google={cfg.google} onSent={setNotice} onIn={onIn} onVerify={(email) => setCode({ kind: 'verify', email })} onSignIn={(email) => { setPrefill(email); to('login'); }} onForgot={() => to('forgot')} /> : <OnlyOnPortal url={cfg.portalUrl ?? 'https://portal.dulcy.io/'} />)
                : mode === 'forgot' ? <Forgot onSent={setNotice} onCode={(email) => setCode({ kind: 'reset', email })} />
                  : <SetPassword onIn={onIn} />}
        </div>
        <p className="mt-5 text-center text-sm text-muted">
          {mode === 'login'
            ? <>New here? <Link onClick={() => to('signup')}>Create an account</Link></>
            : <>Have an account? <Link onClick={() => to('login')}>Sign in</Link></>}
        </p>
        <p className="mt-2 flex items-center justify-center gap-1.5 text-xs text-muted"><Icon name="lock" size={13} />Private. You only ever see your own company.</p>
      </div>
    </div>
  );
}
const Link = ({ onClick, children }: { onClick: () => void; children: ReactNode }) => <button onClick={onClick} className="min-h-11 px-1 font-semibold text-accent-ink underline-offset-2 hover:underline">{children}</button>;

function GoogleButton({ href, label }: { href: string; label: string }) {
  return (
    <>
      <div className="my-5 flex items-center gap-3 text-xs text-muted"><div className="h-px flex-1 bg-line" />or<div className="h-px flex-1 bg-line" /></div>
      <a href={href} className="flex min-h-12 w-full items-center justify-center gap-2.5 rounded-xl border border-line-strong bg-surface font-semibold text-fg transition hover:bg-hover">
        <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>
        {label}
      </a>
    </>
  );
}

function SignIn({ start = '', onIn, google, onForgot, onVerify }: { start?: string; onIn: (u: User) => void; google: boolean; onForgot: () => void; onVerify: (email: string) => void }) {
  const [email, setEmail] = useState(start); const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false); const [error, setError] = useState(() => query().get('error') ?? '');
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setError('');
    try {
      const r = await api<{ user?: User; redirect?: string }>('/auth/login', { body: { email, password } });
      if (r.redirect) { window.location.assign(r.redirect); return; } // a Dulcy team login: HQ
      if (r.user) onIn(r.user);
    } catch (err) {
      if (err instanceof ApiError && err.data?.verify) { onVerify(email); return; } // the account still needs its emailed code
      setError((err as Error).message);
    } finally { setBusy(false); setPassword(''); }
  };
  return (
    <>
      <form onSubmit={submit} className="space-y-4">
        <label className="block text-sm font-medium text-fg-2">Email<input className={inputCls} type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} /></label>
        <label className="block text-sm font-medium text-fg-2">Password<input className={inputCls} type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} /></label>
        {error && <ErrorBox error={error} />}
        <Button type="submit" tone="accent" size="lg" disabled={busy} className="w-full">{busy ? 'Signing in…' : 'Sign in'}</Button>
        <button type="button" onClick={onForgot} className="block min-h-10 w-full text-center text-sm font-medium text-muted hover:text-fg">Forgot your password?</button>
      </form>
      {google && <GoogleButton href="/hq/api/auth/google/start" label="Sign in with Google" />}
    </>
  );
}

/** The hq.dulcy.io/portal preview: client accounts are created on portal.dulcy.io only (Alex, 2026-11-30). */
function OnlyOnPortal({ url }: { url: string }) {
  return <p className="text-sm text-fg-2">Client accounts are created on <a className="font-semibold text-accent-ink underline" href={`${url}#/signup`}>{url.replace(/^https:\/\//, '').replace(/\/$/, '')}</a>.</p>;
}

function SignUp({ google, onSent, onIn, onVerify, onSignIn, onForgot }: { google: boolean; onSent: (m: string) => void; onIn: (u: User) => void; onVerify: (email: string) => void; onSignIn: (email: string) => void; onForgot: () => void }) {
  const [f, setF] = useState({ name: '', email: '', password: '', password2: '' });
  const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  // Round 2 (Alex 2026-11-30): the email already has an account (any login): say so, before any code.
  const [exists, setExists] = useState<{ email: string; message: string } | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (f.password.length < 12) { setError('The password needs at least 12 characters.'); return; }
    if (f.password !== f.password2) { setError('The two passwords are not the same.'); return; }
    setBusy(true); setError('');
    // A known contact or company domain is linked at once and signed in; anyone else waits for the Dulcy team.
    try { const r = await api<{ message?: string; user?: User; verify?: boolean }>('/auth/signup', { body: { ...f, portal: true } }); if (r.user) onIn(r.user); else if (r.verify) onVerify(f.email.trim().toLowerCase()); else onSent(r.message ?? ''); }
    catch (err) {
      if (err instanceof ApiError && err.data?.clash === 'exists') { setExists({ email: String(err.data.email ?? f.email.trim().toLowerCase()), message: err.message }); return; }
      setError((err as Error).message);
    } finally { setBusy(false); }
  };
  if (exists) return (
    <div role="alert" className="space-y-4 text-center">
      <span className="mx-auto grid h-12 w-12 place-items-center rounded-full bg-accent-soft text-accent-ink"><Icon name="user" size={22} /></span>
      <p className="text-[15px] font-semibold text-fg">{exists.message}</p>
      <p className="text-sm text-muted [overflow-wrap:anywhere]">{exists.email}</p>
      <Button tone="accent" size="lg" className="w-full" onClick={() => onSignIn(exists.email)}>Sign in</Button>
      <button type="button" onClick={onForgot} className="block min-h-10 w-full text-center text-sm font-medium text-muted hover:text-fg">Reset your password</button>
    </div>
  );
  return (
    <>
      <form onSubmit={submit} className="space-y-4" noValidate>
        <label className="block text-sm font-medium text-fg-2">Your name<input className={inputCls} autoComplete="name" required maxLength={80} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
        <label className="block text-sm font-medium text-fg-2">Work email<input className={inputCls} type="email" autoComplete="email" required value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></label>
        <label className="block text-sm font-medium text-fg-2">Password<input className={inputCls} type="password" autoComplete="new-password" required value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /><span className="mt-1 block text-xs text-muted">At least 12 characters.</span></label>
        <label className="block text-sm font-medium text-fg-2">Password again<input className={inputCls} type="password" autoComplete="new-password" required value={f.password2} onChange={(e) => setF({ ...f, password2: e.target.value })} /></label>
        {error && <ErrorBox error={error} />}
        <Button type="submit" tone="accent" size="lg" disabled={busy || !f.name || !f.email} className="w-full">{busy ? 'Sending…' : 'Create account'}</Button>
      </form>
      {google && <GoogleButton href="/hq/api/auth/google/start?mode=signup" label="Continue with Google" />}
    </>
  );
}

function Forgot({ onSent, onCode }: { onSent: (m: string) => void; onCode: (email: string) => void }) {
  const [email, setEmail] = useState(''); const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setError('');
    try { const r = await api<{ message: string; code?: boolean }>('/auth/forgot', { body: { email } }); if (r.code) onCode(email.trim().toLowerCase()); else onSent(r.message); }
    catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  };
  return (
    <form onSubmit={submit} className="space-y-4">
      <label className="block text-sm font-medium text-fg-2">Email<input className={inputCls} type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} /></label>
      {error && <ErrorBox error={error} />}
      <Button type="submit" tone="accent" size="lg" disabled={busy || !email} className="w-full">{busy ? 'Sending…' : 'Ask for a new password'}</Button>
    </form>
  );
}

/** The emailed 6-digit code: finish a sign-up, or set a new password. "Send a new code" is limited on the server. */
function CodeForm({ kind, email, onIn, onSent }: { kind: 'verify' | 'reset'; email: string; onIn: (u: User) => void; onSent: (m: string) => void }) {
  const [f, setF] = useState({ code: '', password: '', password2: '' });
  const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [info, setInfo] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setError(''); setInfo('');
    try {
      const r = kind === 'verify'
        ? await api<{ user?: User; message?: string }>('/auth/verify', { body: { email, code: f.code } })
        : await api<{ user?: User; message?: string }>('/auth/reset', { body: { email, ...f } });
      if (r.user) onIn(r.user); else onSent(r.message ?? '');
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  };
  const resend = async () => {
    setError(''); setInfo('');
    try { const r = await api<{ message: string }>('/auth/verify-resend', { body: { email, purpose: kind } }); setInfo(r.message); } catch (err) { setError((err as Error).message); }
  };
  const ready = /^\d{6}$/.test(f.code) && (kind === 'verify' || (f.password.length >= 12 && f.password === f.password2));
  return (
    <form onSubmit={submit} className="space-y-4" noValidate>
      <label className="block text-sm font-medium text-fg-2">6-digit code<input className={inputCls} inputMode="numeric" autoComplete="one-time-code" maxLength={6} required value={f.code} onChange={(e) => setF({ ...f, code: e.target.value.replace(/\D/g, '').slice(0, 6) })} /></label>
      {kind === 'reset' && <>
        <label className="block text-sm font-medium text-fg-2">New password<input className={inputCls} type="password" autoComplete="new-password" required value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /><span className="mt-1 block text-xs text-muted">At least 12 characters.</span></label>
        <label className="block text-sm font-medium text-fg-2">New password again<input className={inputCls} type="password" autoComplete="new-password" required value={f.password2} onChange={(e) => setF({ ...f, password2: e.target.value })} /></label>
      </>}
      {error && <ErrorBox error={error} />}
      {info && <p className="text-sm text-muted">{info}</p>}
      <Button type="submit" tone="accent" size="lg" disabled={busy || !ready} className="w-full">{busy ? 'Checking…' : kind === 'verify' ? 'Confirm my email' : 'Set password and sign in'}</Button>
      <button type="button" onClick={() => void resend()} className="block min-h-10 w-full text-center text-sm font-medium text-muted hover:text-fg">Send a new code</button>
    </form>
  );
}

function SetPassword({ onIn }: { onIn: (u: User) => void }) {
  const [token] = useState(() => query().get('t') ?? '');
  const [f, setF] = useState({ password: '', password2: '' }); const [busy, setBusy] = useState(false); const [error, setError] = useState(token ? '' : 'This link is not complete. Ask your Dulcy team for a new one.');
  // The token stays out of the address bar (and so out of history) once read.
  useEffect(() => { if (token) setHash('set-password'); }, [token]);
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setError('');
    try { const r = await api<{ user: User }>('/auth/set-password', { body: { token, ...f } }); onIn(r.user); }
    catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  };
  return (
    <form onSubmit={submit} className="space-y-4">
      <label className="block text-sm font-medium text-fg-2">New password<input className={inputCls} type="password" autoComplete="new-password" required value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /><span className="mt-1 block text-xs text-muted">At least 12 characters.</span></label>
      <label className="block text-sm font-medium text-fg-2">New password again<input className={inputCls} type="password" autoComplete="new-password" required value={f.password2} onChange={(e) => setF({ ...f, password2: e.target.value })} /></label>
      {error && <ErrorBox error={error} />}
      <Button type="submit" tone="accent" size="lg" disabled={busy || !token || f.password.length < 12 || f.password !== f.password2} className="w-full">{busy ? 'Saving…' : 'Set password and sign in'}</Button>
    </form>
  );
}
