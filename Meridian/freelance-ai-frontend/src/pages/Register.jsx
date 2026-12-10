import React, { useState, useEffect, useRef } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowLeft, ArrowRight, Check, Eye, EyeOff, Lock, Mail, User } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { AuthLayout } from '../components/auth-layout';
import { Alert, Button, Field, Input } from '../components/ui';
import { cn } from '@/lib/utils';

/**
 * Create account — two steps, with an emailed code in between.
 *
 * ── WHY THE CODE HAS SIX BOXES ──────────────────────────────────────────
 *
 * A single text field for a six-digit code reads as "type something here".
 * Six boxes say how many digits are expected before the person starts, which
 * removes the most common failure — typing five digits and wondering why the
 * button does nothing. Paste still works: pasting into any box fills all six,
 * because people copy the code out of their mail client rather than retype it.
 */

const PASSWORD_RULES = [
  { label: 'At least 8 characters', test: (p) => p.length >= 8 },
  { label: 'One letter', test: (p) => /[a-zA-Z]/.test(p) },
  { label: 'One number', test: (p) => /\d/.test(p) },
];

const OtpBoxes = ({ value, onChange, disabled }) => {
  const refs = useRef([]);

  /**
   * Accepts one digit, or a whole code dropped into one box.
   *
   * The multi-digit branch is not a nicety. Phone keyboards offer the code
   * from the SMS or mail app as a single autofill, password managers paste
   * the whole string, and both land entirely in whichever box has focus. A
   * `maxLength={1}` attribute would silently throw away five of the six
   * digits, so the distribution happens here instead.
   */
  const setDigit = (i, raw) => {
    const digits = String(raw).replace(/\D/g, '');
    if (digits.length > 1) {
      const next = (value.slice(0, i) + digits).slice(0, 6);
      onChange(next);
      refs.current[Math.min(next.length, 5)]?.focus();
      return;
    }
    const next = value.padEnd(6, ' ').split('');
    next[i] = digits;
    onChange(next.join('').replace(/\s/g, '').slice(0, 6));
    if (digits && i < 5) refs.current[i + 1]?.focus();
  };

  return (
    <div className="flex justify-between gap-2" role="group" aria-label="Six digit code">
      {Array.from({ length: 6 }).map((_, i) => (
        <input
          key={i}
          ref={(el) => (refs.current[i] = el)}
          value={value[i] || ''}
          disabled={disabled}
          inputMode="numeric"
          autoComplete={i === 0 ? 'one-time-code' : 'off'}
          aria-label={`Digit ${i + 1}`}
          onChange={(e) => {
            const raw = e.target.value.replace(/\D/g, '');
            // One keystroke in a box that already holds a digit should
            // replace it, not append — so take the last character when the
            // input grew by exactly one.
            setDigit(i, raw.length === 2 && value[i] ? raw.slice(-1) : raw);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Backspace' && !value[i] && i > 0) refs.current[i - 1]?.focus();
            if (e.key === 'ArrowLeft' && i > 0) refs.current[i - 1]?.focus();
            if (e.key === 'ArrowRight' && i < 5) refs.current[i + 1]?.focus();
          }}
          onPaste={(e) => {
            e.preventDefault();
            const digits = e.clipboardData.getData('text').replace(/\D/g, '').slice(0, 6);
            if (digits) {
              onChange(digits);
              refs.current[Math.min(digits.length, 5)]?.focus();
            }
          }}
          className={cn(
            'num h-12 w-full rounded-md border border-line bg-surface-inset text-center',
            'text-[18px] text-ink outline-none transition-colors',
            'focus:border-accent focus:ring-[3px] focus:ring-accent-soft',
            'disabled:opacity-50'
          )}
        />
      ))}
    </div>
  );
};

const Register = () => {
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [otp, setOtp] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  const [step, setStep] = useState('FORM');
  const [error, setError] = useState('');
  const [successMsg, setSuccessMsg] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [resendCooldown, setResendCooldown] = useState(0);

  const { requestSignupOtp, verifySignupOtp } = useAuth();
  const navigate = useNavigate();

  useEffect(() => {
    if (resendCooldown <= 0) return undefined;
    const timer = setInterval(() => setResendCooldown((p) => p - 1), 1000);
    return () => clearInterval(timer);
  }, [resendCooldown]);

  const passwordChecks = PASSWORD_RULES.map((r) => ({ ...r, ok: r.test(password) }));
  const passwordStrong = passwordChecks.every((c) => c.ok);

  const handleRequestOtp = async (e) => {
    e.preventDefault();
    setError('');
    setSuccessMsg('');

    if (password.length < 8) {
      setError('Password must be at least 8 characters long.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await requestSignupOtp(fullName, email, password);
      setSuccessMsg(res.message || `Verification code sent to ${email}`);
      setStep('OTP');
      setResendCooldown(60);
    } catch (err) {
      setError(
        err.response?.data?.message || 'Could not send the verification code. Check your details.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleVerifyOtp = async (e) => {
    e.preventDefault();
    setError('');

    if (otp.trim().length !== 6) {
      setError('Enter all six digits of the code.');
      return;
    }

    setSubmitting(true);
    try {
      await verifySignupOtp(email, otp);
      navigate('/dashboard');
    } catch (err) {
      setError(err.response?.data?.message || 'That code is wrong or has expired.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleResendOtp = async () => {
    if (resendCooldown > 0) return;
    setError('');
    setSubmitting(true);
    try {
      const res = await requestSignupOtp(fullName, email, password);
      setSuccessMsg(res.message || 'A new code is on its way.');
      setResendCooldown(60);
    } catch (err) {
      setError(err.response?.data?.message || 'Could not resend the code. Try again shortly.');
    } finally {
      setSubmitting(false);
    }
  };

  if (step === 'OTP') {
    return (
      <AuthLayout
        title="Check your email"
        subtitle={
          <>
            A six-digit code is on its way to{' '}
            <span className="font-medium text-ink">{email}</span>. It expires in ten minutes.
          </>
        }
        footer={
          <button
            onClick={() => setStep('FORM')}
            className="inline-flex items-center gap-1.5 text-[12.5px] text-ink-2 transition-colors hover:text-ink"
          >
            <ArrowLeft className="size-3.5" aria-hidden />
            Use a different email
          </button>
        }
      >
        <form onSubmit={handleVerifyOtp} className="space-y-5">
          {error && (
            <Alert tone="error" onDismiss={() => setError('')}>
              {error}
            </Alert>
          )}
          {successMsg && !error && <Alert tone="success">{successMsg}</Alert>}

          <OtpBoxes value={otp} onChange={setOtp} disabled={submitting} />

          <Button
            type="submit"
            variant="primary"
            size="lg"
            loading={submitting}
            disabled={otp.length !== 6}
            className="w-full"
          >
            {submitting ? 'Verifying' : 'Verify and continue'}
            {!submitting && <ArrowRight className="size-4" aria-hidden />}
          </Button>

          <p className="text-center text-[12px] text-ink-3">
            Didn't get it?{' '}
            {resendCooldown > 0 ? (
              <span>
                Resend in <span className="num">{resendCooldown}s</span>
              </span>
            ) : (
              <button
                type="button"
                onClick={handleResendOtp}
                className="font-medium text-accent hover:underline underline-offset-4"
              >
                Send another code
              </button>
            )}
          </p>
        </form>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout
      title="Create your account"
      subtitle="One resume, and the rest of the search gets quieter."
      footer={
        <p className="text-[12.5px] text-ink-2">
          Already have an account?{' '}
          <Link to="/login" className="font-medium text-accent hover:underline underline-offset-4">
            Sign in
          </Link>
        </p>
      }
    >
      <form onSubmit={handleRequestOtp} className="space-y-4">
        {error && (
          <Alert tone="error" onDismiss={() => setError('')}>
            {error}
          </Alert>
        )}

        <Field label="Full name" htmlFor="fullName">
          <div className="relative">
            <User className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-ink-3" aria-hidden />
            <Input
              id="fullName"
              type="text"
              required
              autoComplete="name"
              placeholder="Abdul Wajid"
              className="pl-9.5"
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
            />
          </div>
        </Field>

        <Field
          label="Email"
          htmlFor="email"
          hint="We send a verification code here, and nothing else."
        >
          <div className="relative">
            <Mail className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-ink-3" aria-hidden />
            <Input
              id="email"
              type="email"
              required
              autoComplete="email"
              placeholder="you@example.com"
              className="pl-9.5"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>
        </Field>

        <Field label="Password" htmlFor="password">
          <div className="relative">
            <Lock className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-ink-3" aria-hidden />
            <Input
              id="password"
              type={showPassword ? 'text' : 'password'}
              required
              autoComplete="new-password"
              placeholder="At least 8 characters"
              className="pl-9.5 pr-10"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            <button
              type="button"
              onClick={() => setShowPassword((v) => !v)}
              aria-label={showPassword ? 'Hide password' : 'Show password'}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-ink-3 transition-colors hover:text-ink"
            >
              {showPassword ? <EyeOff className="size-4" aria-hidden /> : <Eye className="size-4" aria-hidden />}
            </button>
          </div>
        </Field>

        {/* The requirements appear once there is something to measure, so an
            untouched form is not already telling the person what they got
            wrong. */}
        {password.length > 0 && (
          <ul className="space-y-1 pt-0.5">
            {passwordChecks.map((c) => (
              <li
                key={c.label}
                className={cn(
                  'flex items-center gap-2 text-[11.5px] transition-colors',
                  c.ok ? 'text-positive' : 'text-ink-3'
                )}
              >
                <span
                  className={cn(
                    'grid size-3.5 shrink-0 place-items-center rounded-full border',
                    c.ok ? 'border-positive bg-positive-soft' : 'border-line'
                  )}
                >
                  {c.ok && <Check className="size-2.5" aria-hidden />}
                </span>
                {c.label}
              </li>
            ))}
          </ul>
        )}

        <Button
          type="submit"
          variant="primary"
          size="lg"
          loading={submitting}
          disabled={!fullName.trim() || !email.trim() || !passwordStrong}
          className="w-full"
        >
          {submitting ? 'Sending code' : 'Create account'}
          {!submitting && <ArrowRight className="size-4" aria-hidden />}
        </Button>
      </form>
    </AuthLayout>
  );
};

export default Register;
