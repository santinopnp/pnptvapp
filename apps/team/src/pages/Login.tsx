import { useState, useEffect, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { Mail, Loader2, ArrowRight, MessageCircle, ShieldOff, ChevronLeft } from 'lucide-react';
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
    if (!loading && user) navigate('/dashboard', { replace: true });
  }, [user, loading, navigate]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('auth') === 'success') {
      refetch().then(() => navigate('/dashboard', { replace: true }));
    }
    if (params.get('auth') === 'no_role') setStep('no_access');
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
      setError(err instanceof ApiError ? (err.message || 'Failed to send link. Try again.') : 'Something went wrong.');
    } finally {
      setSubmitting(false);
    }
  }

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center" style={{ backgroundColor: '#06060c' }}>
        <Loader2 className="w-7 h-7 animate-spin" style={{ color: '#D4007A' }} />
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col items-center justify-center px-4 py-10 relative overflow-hidden" style={{ backgroundColor: '#06060c' }}>

      {/* Aurora background */}
      <div className="fixed inset-0 pointer-events-none" style={{
        background: 'radial-gradient(ellipse 100% 60% at 20% 0%, rgba(147,51,234,0.18) 0%, transparent 60%), radial-gradient(ellipse 80% 50% at 80% 100%, rgba(212,0,122,0.15) 0%, transparent 60%)',
      }} />
      <div className="fixed inset-0 pointer-events-none" style={{
        background: 'radial-gradient(ellipse 60% 40% at 50% 50%, rgba(212,0,122,0.06) 0%, transparent 70%)',
      }} />

      {/* Subtle grid */}
      <div className="fixed inset-0 pointer-events-none opacity-[0.03]" style={{
        backgroundImage: 'linear-gradient(rgba(255,255,255,0.5) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,0.5) 1px, transparent 1px)',
        backgroundSize: '48px 48px',
      }} />

      <div className="relative w-full max-w-[380px]">

        {/* Logo */}
        <div className="flex flex-col items-center mb-10">
          <div className="relative mb-5">
            {/* Outer glow ring */}
            <div className="absolute inset-0 rounded-2xl blur-xl opacity-60" style={{
              background: 'linear-gradient(135deg, #D4007A, #9333ea)',
              transform: 'scale(1.3)',
            }} />
            <div
              className="relative w-16 h-16 rounded-2xl flex items-center justify-center"
              style={{ background: 'linear-gradient(135deg, #D4007A 0%, #9333ea 100%)' }}
            >
              {/* PNP lettermark */}
              <span className="font-black text-white tracking-tighter" style={{ fontSize: '22px', letterSpacing: '-0.05em' }}>
                PNP
              </span>
            </div>
          </div>
          <h1 className="text-[22px] font-bold text-white tracking-tight mb-1">Team Hub</h1>
          <p className="text-[13px] font-medium" style={{ color: '#6666888' }}>
            Internal workspace · Members only
          </p>
        </div>

        {/* Card */}
        <div
          className="rounded-2xl p-6"
          style={{
            background: 'rgba(255,255,255,0.04)',
            border: '1px solid rgba(255,255,255,0.08)',
            backdropFilter: 'blur(20px)',
            boxShadow: '0 0 0 1px rgba(212,0,122,0.08) inset, 0 24px 48px rgba(0,0,0,0.4)',
          }}
        >

          {step === 'form' && (
            <>
              {/* Google */}
              <button
                onClick={auth.googleStart}
                className="w-full flex items-center justify-center gap-3 py-3 px-4 rounded-xl font-medium text-sm transition-all"
                style={{
                  background: 'rgba(255,255,255,0.06)',
                  border: '1px solid rgba(255,255,255,0.1)',
                  color: '#e8e8f0',
                }}
                onMouseEnter={e => (e.currentTarget.style.background = 'rgba(255,255,255,0.1)')}
                onMouseLeave={e => (e.currentTarget.style.background = 'rgba(255,255,255,0.06)')}
              >
                <svg className="w-[18px] h-[18px] flex-shrink-0" viewBox="0 0 24 24">
                  <path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" fill="#4285F4" />
                  <path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853" />
                  <path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" fill="#FBBC05" />
                  <path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" fill="#EA4335" />
                </svg>
                Continue with Google
              </button>

              <div className="flex items-center gap-3 my-4">
                <div className="flex-1 h-px" style={{ background: 'rgba(255,255,255,0.08)' }} />
                <span className="text-xs font-medium" style={{ color: '#55557a' }}>or</span>
                <div className="flex-1 h-px" style={{ background: 'rgba(255,255,255,0.08)' }} />
              </div>

              <form onSubmit={handleMagicLink} className="space-y-3">
                <div className="relative">
                  <Mail className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 pointer-events-none" style={{ color: '#55557a' }} />
                  <input
                    type="email"
                    value={email}
                    onChange={e => setEmail(e.target.value)}
                    placeholder="you@pnptv.app"
                    required
                    className="w-full pl-10 pr-4 py-3 rounded-xl text-sm outline-none transition-all"
                    style={{
                      background: 'rgba(255,255,255,0.05)',
                      border: '1px solid rgba(255,255,255,0.1)',
                      color: '#f0f0f8',
                    }}
                    onFocus={e => { e.target.style.borderColor = 'rgba(212,0,122,0.6)'; e.target.style.background = 'rgba(212,0,122,0.05)'; }}
                    onBlur={e => { e.target.style.borderColor = 'rgba(255,255,255,0.1)'; e.target.style.background = 'rgba(255,255,255,0.05)'; }}
                  />
                </div>

                {error && (
                  <p className="text-xs text-center px-1" style={{ color: '#f87171' }}>{error}</p>
                )}

                <button
                  type="submit"
                  disabled={submitting || !email.trim()}
                  className="w-full flex items-center justify-center gap-2 py-3 rounded-xl font-semibold text-sm transition-all disabled:opacity-40 disabled:cursor-not-allowed"
                  style={{
                    background: submitting || !email.trim()
                      ? 'rgba(212,0,122,0.4)'
                      : 'linear-gradient(135deg, #D4007A 0%, #a020c0 50%, #9333ea 100%)',
                    color: 'white',
                    boxShadow: email.trim() && !submitting ? '0 0 24px rgba(212,0,122,0.35)' : 'none',
                  }}
                >
                  {submitting ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <>Send magic link <ArrowRight className="w-4 h-4" /></>
                  )}
                </button>
              </form>
            </>
          )}

          {step === 'sent' && (
            <div className="text-center py-2">
              <div
                className="w-14 h-14 rounded-2xl flex items-center justify-center mx-auto mb-5"
                style={{
                  background: 'linear-gradient(135deg, rgba(212,0,122,0.2), rgba(147,51,234,0.2))',
                  border: '1px solid rgba(212,0,122,0.25)',
                }}
              >
                <Mail className="w-6 h-6" style={{ color: '#D4007A' }} />
              </div>
              <h2 className="text-base font-bold text-white mb-2">Check your inbox</h2>
              <p className="text-sm leading-relaxed mb-5" style={{ color: '#8888aa' }}>
                Link sent to <span className="font-medium" style={{ color: '#d0d0e8' }}>{email}</span>.
                <br />Expires in 15 minutes.
              </p>
              <button
                onClick={() => setStep('form')}
                className="inline-flex items-center gap-1.5 text-xs font-medium transition-opacity hover:opacity-70"
                style={{ color: '#D4007A' }}
              >
                <ChevronLeft className="w-3.5 h-3.5" />
                Use a different email
              </button>
            </div>
          )}

          {step === 'no_access' && (
            <div className="text-center py-2">
              <div
                className="w-14 h-14 rounded-2xl flex items-center justify-center mx-auto mb-5"
                style={{
                  background: 'rgba(239,68,68,0.1)',
                  border: '1px solid rgba(239,68,68,0.2)',
                }}
              >
                <ShieldOff className="w-6 h-6" style={{ color: '#f87171' }} />
              </div>
              <h2 className="text-base font-bold text-white mb-2">No access yet</h2>
              <p className="text-sm leading-relaxed mb-5" style={{ color: '#8888aa' }}>
                Your account doesn't have a team role.
                <br />DM Santino to get access.
              </p>
              <a
                href="https://t.me/SantinoFurioso"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl text-sm font-semibold transition-all"
                style={{
                  background: 'linear-gradient(135deg, #D4007A, #9333ea)',
                  color: 'white',
                  boxShadow: '0 0 20px rgba(212,0,122,0.3)',
                }}
              >
                <MessageCircle className="w-4 h-4" />
                DM @SantinoFurioso
              </a>
              <div className="mt-4">
                <button
                  onClick={() => setStep('form')}
                  className="text-xs font-medium transition-opacity hover:opacity-70"
                  style={{ color: '#55557a' }}
                >
                  Try another account
                </button>
              </div>
            </div>
          )}

        </div>

        <p className="text-center text-xs mt-6" style={{ color: '#33334a' }}>
          PNPtv · Internal only
        </p>
      </div>
    </div>
  );
}
