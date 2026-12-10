import React, { useState, useEffect } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowLeft, ArrowRight, CheckCircle2, Eye, EyeOff, Lock, Mail } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { AuthLayout } from '../components/auth-layout';
import { Alert, Button, Field, Input } from '../components/ui';

/**
 * Reset password — email, then code and new password, then done.
 *
 * The code and the new password are on the SAME step on purpose. Splitting
 * them into three screens means a person who mistypes the password has to
 * request a second code, because the first one is spent by the time they
 * find out. One submission, one code.
 */
const ForgotPassword = () => {
  const [email, setEmail] = useState('');
  const [otp, setOtp] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  const [step, setStep] = useState('EMAIL');
  const [error, setError] = useState('');
  const [successMsg, setSuccessMsg] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [resendCooldown, setResendCooldown] = useState(0);

  const { requestForgotPasswordOtp, verifyForgotPasswordOtp } = useAuth();
  const navigate = useNavigate();

  useEffect(() => {
    if (resendCooldown <= 0) return undefined;
    const timer = setInterval(() => setResendCooldown((p) => p - 1), 1000);
    return () => clearInterval(timer);
  }, [resendCooldown]);

  const mismatch = confirmPassword.length > 0 && newPassword !== confirmPassword;

  const handleRequestOtp = async (e) => {
    e.preventDefault();
    setError('');
    setSuccessMsg('');

    if (!email.trim()) {
      setError('Enter the email address on your account.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await requestForgotPasswordOtp(email.trim());
      setSuccessMsg(res.message || `Reset code sent to ${email}`);
      setStep('RESET');
      setResendCooldown(60);
    } catch (err) {
      setError(err.response?.data?.message || 'Could not send a reset code to that address.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleResetPassword = async (e) => {
    e.preventDefault();
    setError('');

    if (otp.trim().length !== 6) {
      setError('Enter all six digits of the code.');
      return;
    }
    if (newPassword.length < 8) {
      setError('The new password must be at least 8 characters.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('The two passwords do not match.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await verifyForgotPasswordOtp(email.trim(), otp.trim(), newPassword);
      setSuccessMsg(res.message || 'Your password has been changed.');
      setStep('SUCCESS');
    } catch (err) {
      setError(err.response?.data?.message || 'That code is wrong or has expired.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleResendOtp = async () => {
    if (resendCooldown > 0 || submitting) return;
    setError('');
    setSubmitting(true);
    try {
      const res = await requestForgotPasswordOtp(email.trim());
      setSuccessMsg(res.message || 'A new code is on its way.');
      setResendCooldown(60);
    } catch (err) {
      setError(err.response?.data?.message || 'Could not resend the code.');
    } finally {
      setSubmitting(false);
    }
  };

  // ── Done ───────────────────────────────────────────────────────
  if (step === 'SUCCESS') {
    return (
      <AuthLayout title="Password changed" subtitle="You can sign in with it now.">
        <div className="space-y-5">
          <div className="flex items-start gap-3 rounded-md border border-positive-line bg-positive-soft px-4 py-3.5">
            <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-positive" aria-hidden />
            <p className="text-[12.5px] leading-relaxed text-ink">{successMsg}</p>
          </div>
          <Button variant="primary" size="lg" className="w-full" onClick={() => navigate('/login')}>
            Go to sign in
            <ArrowRight className="size-4" aria-hidden />
          </Button>
        </div>
      </AuthLayout>
    );
  }

  // ── Code + new password ────────────────────────────────────────
  if (step === 'RESET') {
    return (
      <AuthLayout
        title="Set a new password"
        subtitle={
          <>
            Enter the six-digit code sent to{' '}
            <span className="font-medium text-ink">{email}</span> and choose a new password.
          </>
        }
        footer={
          <button
            onClick={() => setStep('EMAIL')}
            className="inline-flex items-center gap-1.5 text-[12.5px] text-ink-2 transition-colors hover:text-ink"
          >
            <ArrowLeft className="size-3.5" aria-hidden />
            Use a different email
          </button>
        }
      >
        <form onSubmit={handleResetPassword} className="space-y-4">
          {error && (
            <Alert tone="error" onDismiss={() => setError('')}>
              {error}
            </Alert>
          )}
          {successMsg && !error && <Alert tone="success">{successMsg}</Alert>}

          <Field label="Verification code" htmlFor="otp">
            <Input
              id="otp"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              placeholder="000000"
              className="num text-center text-[17px] tracking-[0.4em]"
              value={otp}
              onChange={(e) => setOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
            />
          </Field>

          <Field label="New password" htmlFor="newPassword" hint="At least 8 characters.">
            <div className="relative">
              <Lock className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-ink-3" aria-hidden />
              <Input
                id="newPassword"
                type={showPassword ? 'text' : 'password'}
                autoComplete="new-password"
                placeholder="••••••••••"
                className="pl-9.5 pr-10"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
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

          <Field
            label="Confirm new password"
            htmlFor="confirmPassword"
            error={mismatch ? 'These do not match.' : ''}
          >
            <div className="relative">
              <Lock className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-ink-3" aria-hidden />
              <Input
                id="confirmPassword"
                type={showPassword ? 'text' : 'password'}
                autoComplete="new-password"
                placeholder="••••••••••"
                className="pl-9.5"
                invalid={mismatch}
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
              />
            </div>
          </Field>

          <Button
            type="submit"
            variant="primary"
            size="lg"
            loading={submitting}
            disabled={otp.length !== 6 || newPassword.length < 8 || mismatch}
            className="w-full"
          >
            {submitting ? 'Changing password' : 'Change password'}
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

  // ── Email ──────────────────────────────────────────────────────
  return (
    <AuthLayout
      title="Reset your password"
      subtitle="Tell us the address on your account and we will send a code to it."
      footer={
        <Link
          to="/login"
          className="inline-flex items-center gap-1.5 text-[12.5px] text-ink-2 transition-colors hover:text-ink"
        >
          <ArrowLeft className="size-3.5" aria-hidden />
          Back to sign in
        </Link>
      }
    >
      <form onSubmit={handleRequestOtp} className="space-y-4">
        {error && (
          <Alert tone="error" onDismiss={() => setError('')}>
            {error}
          </Alert>
        )}

        <Field label="Email" htmlFor="email">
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

        <Button
          type="submit"
          variant="primary"
          size="lg"
          loading={submitting}
          disabled={!email.trim()}
          className="w-full"
        >
          {submitting ? 'Sending code' : 'Send reset code'}
          {!submitting && <ArrowRight className="size-4" aria-hidden />}
        </Button>
      </form>
    </AuthLayout>
  );
};

export default ForgotPassword;
