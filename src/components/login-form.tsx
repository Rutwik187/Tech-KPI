'use client';

import { useState } from 'react';
import Link from 'next/link';
import { ArrowRight, Check, CircleAlert, LoaderCircle, ShieldCheck, Ticket, ArrowUpRight } from 'lucide-react';
import { authClient } from '@/lib/auth-client';
import { ThemeToggle } from '@/components/theme-toggle';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';

function RequestLines() {
  return (
    <svg className="login-lines" viewBox="0 0 800 660" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <linearGradient id="thread" x1="0" y1="1" x2="1" y2="0">
          <stop stopColor="#5e9aff" />
          <stop offset=".45" stopColor="#526dff" />
          <stop offset=".8" stopColor="#8fbaff" />
          <stop offset="1" stopColor="#4a66fd" stopOpacity=".05" />
        </linearGradient>
      </defs>
      <g fill="none" stroke="url(#thread)" strokeWidth="1">
        {Array.from({ length: 64 }, (_, i) => (
          <path key={i} d={`M-30 ${280+i*7} C240 ${200+i*12} 440 ${950-i*10} 840 ${-60+i*8}`} />
        ))}
      </g>
    </svg>
  );
}

function MicrosoftMark() {
  return (
    <svg viewBox="0 0 20 20" data-icon="inline-start" aria-hidden="true">
      <path fill="#f25022" d="M0 0h9v9H0z" />
      <path fill="#7fba00" d="M11 0h9v9h-9z" />
      <path fill="#00a4ef" d="M0 11h9v9h-9z" />
      <path fill="#ffb900" d="M11 11h9v9h-9z" />
    </svg>
  );
}

export function LoginForm({ configured, oauthError }: { configured: boolean; oauthError?: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(oauthError ?? '');

  async function signIn() {
    setBusy(true);
    setError('');
    try {
      const result = await authClient.signIn.social({ provider: 'microsoft', callbackURL: '/dashboard', errorCallbackURL: '/login' });
      if (result.error) {
        setError('Microsoft sign-in could not start. Please try again or contact your admin.');
        setBusy(false);
      }
    } catch {
      setError('Microsoft sign-in is unavailable right now. Please retry.');
      setBusy(false);
    }
  }

  return (
    <main className="login-page">
      <div className="login-grid">
        <section className="login-story" aria-labelledby="login-story-title">
          <RequestLines />
          <Link href="/login" className="login-brand" aria-label="UG Helpdesk">
            <span>urban<span className="login-brand-light">gabru</span></span>
            <span className="login-brand-product">Helpdesk</span>
          </Link>
          <div className="login-intro">
            <h1 id="login-story-title">Tech support<br />for every team.</h1>
            <p>Request a fix, a change or a new tool. Follow your department’s requests from the first message to the final update.</p>
          </div>
          <figure className="login-example">
            <figcaption>
              <Ticket className="size-4" aria-hidden="true" />
              Sales <ArrowRight className="size-3.5" aria-label="to" /> Tech
              <span>Example request</span>
            </figcaption>
            <p>Add a region filter to the sales report</p>
            <ol className="login-stages">
              {['Raised', 'Assigned', 'In progress', 'Done'].map((stage, index) => (
                <li key={stage} aria-current={stage === 'In progress' ? 'step' : undefined}>
                  <span aria-hidden="true">{index < 2 && <Check className="size-3" />}</span>
                  {stage}
                </li>
              ))}
            </ol>
          </figure>
          <p className="login-tech">Tech assigns tickets, manages projects and tracks KPIs.</p>
        </section>
        <section className="login-panel" aria-labelledby="login-title">
          <ThemeToggle className="login-theme" />
          <div className="login-form">
            <div className="login-symbol" aria-hidden="true">
              <Ticket className="size-8" strokeWidth={1.65} />
            </div>
            <h2 id="login-title">Sign in to UG Helpdesk</h2>
            <p>Use your Urban Gabru Microsoft account.</p>
            <div className="login-actions">
              <Button size="lg" className="login-microsoft" onClick={signIn} disabled={busy || !configured} aria-busy={busy}>
                {busy ? <LoaderCircle data-icon="inline-start" className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <MicrosoftMark />}
                {busy ? 'Connecting to Microsoft…' : 'Continue with Microsoft'}
              </Button>
              {error && (
                <Alert variant="destructive">
                  <CircleAlert aria-hidden="true" />
                  <AlertTitle>Couldn’t sign in</AlertTitle>
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}
              {!configured && (
                <Alert>
                  <ShieldCheck aria-hidden="true" />
                  <AlertDescription>Microsoft sign-in is being connected. Please contact your admin.</AlertDescription>
                </Alert>
              )}
              {process.env.NODE_ENV === 'development' && (
                <Button variant="outline" size="lg" asChild>
                  <Link href="/demo/dashboard">Explore demo<ArrowUpRight aria-hidden="true" /></Link>
                </Button>
              )}
            </div>
            <p className="login-help">Need access? Ask your admin to add your work email.</p>
          </div>
        </section>
      </div>
    </main>
  );
}
