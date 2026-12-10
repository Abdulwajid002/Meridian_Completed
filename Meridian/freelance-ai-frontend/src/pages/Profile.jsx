import React, { useEffect, useState } from 'react';
import AppShell from '../components/AppShell';
import api, { apiErrorMessage } from '../services/api';
import { useAuth } from '../context/AuthContext';
import { Save, AlertCircle, CheckCircle2, Info } from 'lucide-react';

/**
 * Profile page.
 *
 * WHY THIS IS NEW
 *
 * SRS 4.3 "Manage Profile" is a documented feature with REQ-3.x requirements,
 * and the backend endpoints (GET/PUT /api/users/profile) already existed — but
 * there was no page for it, so the feature was unreachable. The sidebar's
 * "Profile" entry pointed at /dashboard like eight others.
 */

const FIELDS = [
  { key: 'full_name', label: 'Full name', placeholder: 'Your name', type: 'text' },
  { key: 'phone', label: 'Phone', placeholder: '+92 300 1234567', type: 'tel' },
  { key: 'location', label: 'Location', placeholder: 'Karachi, Pakistan', type: 'text' },
  { key: 'linkedin_url', label: 'LinkedIn', placeholder: 'https://linkedin.com/in/…', type: 'url' },
  { key: 'github_url', label: 'GitHub', placeholder: 'https://github.com/…', type: 'url' },
  { key: 'portfolio_url', label: 'Portfolio', placeholder: 'https://yoursite.dev', type: 'url' },
];

const Profile = () => {
  const { refreshUser } = useAuth();
  const [form, setForm] = useState({});
  const [email, setEmail] = useState('');
  const [autofilled, setAutofilled] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        const res = await api.get('/users/profile');
        const u = res.data?.user;
        if (u) {
          setEmail(u.email || '');
          setForm({
            full_name: u.full_name || '',
            phone: u.phone || '',
            location: u.location || '',
            linkedin_url: u.linkedin_url || '',
            github_url: u.github_url || '',
            portfolio_url: u.portfolio_url || '',
          });
          // The resume parser fills blank contact fields automatically. Saying
          // so matters, because the phone number in particular is a heuristic
          // guess and the user should check it.
          setAutofilled(Boolean(u.phone || u.linkedin_url || u.github_url || u.portfolio_url));
        }
      } catch (err) {
        setError(apiErrorMessage(err, 'Could not load your profile.'));
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  const handleChange = (key) => (e) => {
    setForm((prev) => ({ ...prev, [key]: e.target.value }));
    setSaved(false);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError('');
    setSaved(false);

    try {
      await api.put('/users/profile', form);
      setSaved(true);
      // Keep the sidebar's name and the cached session in step.
      if (refreshUser) await refreshUser();
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not save your profile.'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <AppShell title="Profile" subtitle="These details are used when generating applications.">
      {loading ? (
        <div style={{ padding: '60px', textAlign: 'center', color: 'var(--text-muted)' }}>
          Loading…
        </div>
      ) : (
        <div style={{ maxWidth: '680px' }}>
          {autofilled && (
            <div
              className="glass-panel"
              style={{
                padding: '14px 18px',
                marginBottom: '20px',
                borderColor: 'var(--border-color)',
                display: 'flex',
                gap: '10px',
                alignItems: 'flex-start',
              }}
            >
              <Info size={16} style={{ color: 'var(--accent-primary)', flexShrink: 0, marginTop: '2px' }} />
              <span style={{ fontSize: '12.5px', color: 'var(--text-secondary)', lineHeight: 1.55 }}>
                Some of these were filled in automatically from your resume. The phone number is a
                best guess from the document text — please check it before relying on it.
              </span>
            </div>
          )}

          {error && (
            <div
              className="glass-panel"
              style={{
                padding: '14px 18px',
                marginBottom: '20px',
                borderColor: 'var(--danger-border)',
                backgroundColor: 'var(--danger-bg)',
                display: 'flex',
                alignItems: 'center',
                gap: '10px',
              }}
            >
              <AlertCircle size={17} style={{ color: 'var(--danger)' }} />
              <span style={{ fontSize: '13.5px' }}>{error}</span>
            </div>
          )}

          <form onSubmit={handleSubmit} className="glass-panel" style={{ padding: '26px' }}>
            {/* Email is the account identity (BR-5) and is not editable here. */}
            <div style={{ marginBottom: '20px' }}>
              <label
                style={{
                  display: 'block',
                  fontSize: '12px',
                  fontWeight: 700,
                  color: 'var(--text-muted)',
                  textTransform: 'uppercase',
                  letterSpacing: '0.5px',
                  marginBottom: '7px',
                }}
              >
                Email
              </label>
              <input
                type="email"
                value={email}
                disabled
                style={{
                  width: '100%',
                  padding: '11px 14px',
                  borderRadius: '10px',
                  fontSize: '13.5px',
                  fontFamily: 'inherit',
                  border: '1px solid var(--border-color)',
                  backgroundColor: 'var(--bg-elevated)',
                  color: 'var(--text-muted)',
                  cursor: 'not-allowed',
                }}
              />
              <p style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '6px' }}>
                Your email identifies your account and cannot be changed.
              </p>
            </div>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))',
                gap: '18px',
                marginBottom: '24px',
              }}
            >
              {FIELDS.map((field) => (
                <div key={field.key}>
                  <label
                    style={{
                      display: 'block',
                      fontSize: '12px',
                      fontWeight: 700,
                      color: 'var(--text-muted)',
                      textTransform: 'uppercase',
                      letterSpacing: '0.5px',
                      marginBottom: '7px',
                    }}
                  >
                    {field.label}
                  </label>
                  <input
                    type={field.type}
                    value={form[field.key] ?? ''}
                    onChange={handleChange(field.key)}
                    placeholder={field.placeholder}
                    style={{
                      width: '100%',
                      padding: '11px 14px',
                      borderRadius: '10px',
                      fontSize: '13.5px',
                      fontFamily: 'inherit',
                      border: '1px solid var(--border-color)',
                      backgroundColor: 'var(--bg-input)',
                      color: 'var(--text-primary)',
                      outline: 'none',
                    }}
                  />
                </div>
              ))}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
              <button type="submit" className="btn-primary" disabled={saving}>
                <Save size={16} />
                <span>{saving ? 'Saving…' : 'Save changes'}</span>
              </button>

              {saved && (
                <span
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                    fontSize: '13px',
                    color: 'var(--success)',
                    fontWeight: 600,
                  }}
                >
                  <CheckCircle2 size={15} />
                  Saved
                </span>
              )}
            </div>
          </form>
        </div>
      )}
    </AppShell>
  );
};

export default Profile;
