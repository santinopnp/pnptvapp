import { useState, useEffect, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { Mail, Loader2, ArrowRight, MessageCircle, Lock } from 'lucide-react';
import { auth, ApiError } from '../lib/api';
import { useAuth } from '../context/AuthContext';

type Step = 'form' | 'sent' | 'no_access';

export function Login() {
  const { user, loading, refetch } = useAuth();
  const navigate = useNavigate();
  const [step, setStep] = useState<Step>('form');
  const [email, setEmail] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!loading && user) {
      navigate('/dashboard', { replace: true });
    }
  }, [user, loading, navigate]);

  // Handle OAuth callback — refetch after redirect
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('auth') === 'success') {
      refetch().then(() => navigate('/dashboard', { replace: true }));
    }
    if (params.get('auth') === 'no_role') {
      setStep('no_access');
    }
  }, [refetch, navigate]);

  async function handleMagicLink(e: FormEvent) {
    e.preventDefault();
    if (!email.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      await auth.magicLinkStart(email.trim());
      setStep('sent');
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message || 'Failed to send magic link. Try again.');
      } else {
        setError('Something went wrong. Please try again.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center" style={{ backgroundColor: '#0a0a0f' }}>
        <Loader2 className="w-8 h-8 animate-spin" style={{ color: '#D4007A' }} />
      </div>
    );
  }

  return (
    <div
      className="min-h-screen flex flex-col items-center justify-center px-4"
      style={{ backgroundColor: '#0a0a0f' }}
    >
      {/* Background glow */}
      <div
        className="fixed inset-0 pointer-events-none"
        style={{
          background:
            'radial-gradient(ellipse 80% 50% at 50% -20%, rgba(212,0,122,0.12) 0%, transparent 70%)',
        }}
      />

      <div className="relative w-full max-w-sm">
        {/* Logo */}
        <div className="flex flex-col items-center mb-8">
          <div
            className="w-16 h-16 rounded-2xl flex items-center justify-center font-bold text-white text-2xl mb-4"
            style={{ background: 'linear-gradient(135deg, #D4007A, #9333ea)' }}
          >
            P
          </div>
          <h1 className="text-2xl font-bold text-white mb-1">PNPtv Team Hub</h1>
          <p style={{ color: '#8888aa' }} className="text-sm text-center">
            Internal workspace — team members only
          </p>
        </div>

        {/* Card */}
        <div
          className="rounded-2xl p-6 border"
          style={{
            backgroundColor: '#111118',
            borderColor: '#2a2a3a',
          }}
        >
          {step === 'form' && (
            <>
              {/* Google OAuth */}
              <button
                onClick={auth.googleStart}
                className="w-full flex items-center justify-center gap-3 py-3 px-4 rounded-xl border font-medium text-sm transition-all hover:bg-white/5 mb-4"
                style={{
                  borderColor: '#2a2a3a',
                  color: '#f0f0f5',
                  backgroundColor: '#1a1a24',
                }}
              >
                <svg className="w-5 h-5" viewBox="0 0 24 24">
                  <path
                    d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
                    fill="#4285F4"
                  />
                  <path
                    d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
                    fill="#34A853"
                  />
                  <path
                    d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
                    fill="#FBBC05"
                  />
                  <path
                    d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
                    fill="#EA4335"
                  />
                </svg>
                Continue with Google
              </button>

              <div className="flex items-center gap-3 mb-4">
                <div className="flex-1 h-px" style={{ backgroundColor: '#2a2a3a' }} />
                <span className="text-xs" style={{ color: '#8888aa' }}>or</span>
                <div className="flex-1 h-px" style={{ backgroundColor: '#2a2a3a' }} />
              </div>

              {/* Magic link form */}
              <form onSubmit={handleMagicLink} className="space-y-3">
                <div className="relative">
                  <Mail
                    className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4"
                    style={{ color: '#8888aa' }}
                  />
                  <input
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="your@pnptv.app"
                    required
                    className="w-full pl-9 pr-4 py-3 rounded-xl text-sm outline-none transition-all"
                    style={{
                      backgroundColor: '#1a1a24',
                      border: '1px solid #2a2a3a',
                      color: '#f0f0f5',
                    }}
                    onFocus={(e) => {
                      e.target.style.borderColor = '#D4007A';
                    }}
                    onBlur={(e) => {
                      e.target.style.borderColor = '#2a2a3a';
                    }}
                  />
                </div>

                {error && (
                  <p className="text-xs text-center" style={{ color: '#e11d48' }}>
                    {error}
                  </p>
                )}

                <button
                  type="submit"
                  disabled={submitting || !email.trim()}
                  className="w-full flex items-center justify-center gap-2 py-3 rounded-xl font-semibold text-sm transition-all disabled:opacity-50 disabled:cursor-not-allowed"
                  style={{
                    background: 'linear-gradient(135deg, #D4007A, #9333ea)',
                    color: 'white',
                  }}
                >
                  {submitting ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <>
                      Send magic link
                      <ArrowRight className="w-4 h-4" />
                    </>
                  )}
                </button>
              </form>
            </>
          )}

          {step === 'sent' && (
            <div className="text-center py-4">
              <div
                className="w-14 h-14 rounded-full flex items-center justify-center mx-auto mb-4"
                style={{ backgroundColor: 'rgba(212,0,122,0.12)' }}
              >
                <Mail className="w-7 h-7" style={{ color: '#D4007A' }} />
              </div>
              <h2 className="text-lg font-semibold text-white mb-2">Check your inbox</h2>
              <p className="text-sm mb-4" style={{ color: '#8888aa' }}>
                We sent a login link to{' '}
                <span style={{ color: '#f0f0f5' }}>{email}</span>. It expires in 15 minutes.
              </p>
              <button
                onClick={() => setStep('form')}
                className="text-sm transition-colors hover:opacity-80"
                style={{ color: '#D4007A' }}
              >
                Use a different email
              </button>
            </div>
          )}

          {step === 'no_access' && (
            <div className="text-center py-4">
              <div
                className="w-14 h-14 rounded-full flex items-center justify-center mx-auto mb-4"
                style={{ backgroundColor: 'rgba(225,29,72,0.12)' }}
              >
                <Lock className="w-7 h-7" style={{ color: '#D4007A' }} />
              </div>
              <h2 className="text-lg font-semibold text-white mb-2">Access restricted</h2>
              <p className="text-sm mb-5" style={{ color: '#8888aa' }}>
                Your account doesn't have a team role yet. Contact Santino to get access.
              </p>
              <a
                href="https://t.me/SantinoFurioso"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl text-sm font-medium transition-all hover:opacity-90"
                style={{
                  backgroundColor: 'rgba(212,0,122,0.12)',
                  border: '1px solid rgba(212,0,122,0.3)',
                  color: '#D4007A',
                }}
              >
                <MessageCircle className="w-4 h-4" />
                DM @SantinoFurioso
              </a>
              <div className="mt-4">
                <button
                  onClick={() => setStep('form')}
                  className="text-sm transition-colors hover:opacity-80"
                  style={{ color: '#8888aa' }}
                >
                  Try another account
                </button>
              </div>
            </div>
          )}
        </div>

        <p className="text-center text-xs mt-6" style={{ color: '#8888aa' }}>
          PNPtv internal use only — not a public platform
        </p>
      </div>
    </div>
  );
}
