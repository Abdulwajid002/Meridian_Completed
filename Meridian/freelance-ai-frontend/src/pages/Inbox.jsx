import React, { useState, useEffect, useCallback } from 'react';
import AppShell from '../components/AppShell';
import api, { apiErrorMessage } from '../services/api';
import {
  Mail, Loader2, RefreshCw, Link2, Unlink, AlertCircle, Check, X, Search,
  Send, Save, Sparkles, Paperclip, Reply, Info, Inbox as InboxIcon,
} from 'lucide-react';

/**
 * Communication Hub (Module 7 — SRS 4.10, 4.11).
 *
 * Connect Gmail, sync and sort job mail, draft and send replies.
 *
 * THE RULE THIS PAGE FOLLOWS
 *
 * Nothing leaves the user's Gmail account without them pressing a button that
 * says it will. Drafts are generated into an editable box, never sent
 * automatically; the application kit shows a full preview before anything is
 * attached; and every send names the recipient in the button's own
 * confirmation. An AI tool with send access on someone's real mailbox has to
 * be boring and predictable about that.
 */

const GENERATE_TIMEOUT_MS = 300000;

const CATEGORY_STYLE = {
  interview_invite: { tone: 'good', label: 'Interview Invite' },
  offer: { tone: 'good', label: 'Offer' },
  action_required: { tone: 'warn', label: 'Action Required' },
  rejection: { tone: 'neutral', label: 'Rejection' },
  other: { tone: 'neutral', label: 'Other' },
};

const PRESETS = [
  { id: 'follow_up', label: 'Follow up' },
  { id: 'cold_outreach', label: 'Cold outreach' },
  { id: 'application', label: 'Apply for a role' },
  { id: 'accept_interview', label: 'Accept interview' },
  { id: 'ask_for_update', label: 'Ask for update' },
  { id: 'negotiate_compensation', label: 'Negotiate pay' },
];

const panel = {
  background: 'var(--bg-card)',
  border: '1px solid var(--border-color)',
  borderRadius: '16px',
  padding: '20px',
  boxShadow: 'var(--card-shadow)',
  backdropFilter: 'blur(12px)',
};

const label = {
  display: 'block',
  fontSize: '12px',
  fontWeight: 700,
  letterSpacing: '0.04em',
  textTransform: 'uppercase',
  color: 'var(--text-muted)',
  marginBottom: '8px',
};

const input = {
  width: '100%',
  padding: '10px 12px',
  background: 'var(--bg-input)',
  border: '1px solid var(--border-color)',
  borderRadius: '10px',
  color: 'var(--text-primary)',
  fontSize: '14px',
  fontFamily: 'inherit',
  outline: 'none',
};

const btn = (variant = 'ghost') => ({
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: '8px',
  padding: '10px 16px',
  borderRadius: '10px',
  fontSize: '14px',
  fontWeight: 600,
  cursor: 'pointer',
  border: '1px solid var(--border-color)',
  background: variant === 'primary' ? 'var(--accent-gradient)' : 'var(--bg-input)',
  color: variant === 'primary' ? '#fff' : 'var(--text-primary)',
  transition: 'all 0.18s ease',
});

const Badge = ({ children, tone = 'neutral', title }) => {
  const tones = {
    neutral: { bg: 'var(--bg-input)', fg: 'var(--text-secondary)', bd: 'var(--border-color)' },
    warn: { bg: 'var(--warning-bg)', fg: 'var(--warning)', bd: 'var(--warning-border)' },
    good: { bg: 'var(--success-bg)', fg: 'var(--success)', bd: 'var(--success-border)' },
    info: { bg: 'rgba(99,102,241,0.12)', fg: 'var(--accent-primary)', bd: 'rgba(99,102,241,0.3)' },
    danger: { bg: 'var(--danger-bg)', fg: 'var(--danger)', bd: 'var(--danger-border)' },
  };
  const t = tones[tone] || tones.neutral;
  return (
    <span
      title={title}
      style={{
        display: 'inline-flex', alignItems: 'center', gap: '5px',
        padding: '3px 9px', borderRadius: '999px', fontSize: '11px',
        fontWeight: 700, letterSpacing: '0.03em',
        background: t.bg, color: t.fg, border: `1px solid ${t.bd}`,
      }}
    >
      {children}
    </span>
  );
};

/** Highlights [PLACEHOLDERS] before the user sends to a real recruiter. */
const PlaceholderNotice = ({ text }) => {
  const found = [...new Set((text || '').match(/\[[A-Z][A-Z0-9 _/-]{1,38}\]/g) || [])];
  if (found.length === 0) return null;
  return (
    <div
      style={{
        display: 'flex', gap: '10px', padding: '12px 14px', marginTop: '12px',
        background: 'var(--warning-bg)', border: '1px solid var(--warning-border)',
        borderRadius: '10px', fontSize: '13px', color: 'var(--text-secondary)',
      }}
    >
      <Info size={16} style={{ color: 'var(--warning)', flexShrink: 0, marginTop: '1px' }} />
      <div>
        <strong style={{ color: 'var(--warning)' }}>
          Fill in {found.length} placeholder{found.length === 1 ? '' : 's'} before sending:
        </strong>{' '}
        {found.join(', ')}
      </div>
    </div>
  );
};

const Inbox = () => {
  const [gmail, setGmail] = useState(null);
  const [emails, setEmails] = useState([]);
  const [counts, setCounts] = useState({ total: 0 });
  const [labels, setLabels] = useState({});
  const [category, setCategory] = useState('');
  const [search, setSearch] = useState('');
  const [viewing, setViewing] = useState(null);

  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [syncResult, setSyncResult] = useState(null);

  // Composer
  const [composerOpen, setComposerOpen] = useState(false);
  const [preset, setPreset] = useState('follow_up');
  const [to, setTo] = useState('');
  const [subject, setSubject] = useState('');
  const [bodyText, setBodyText] = useState('');
  const [company, setCompany] = useState('');
  const [notes, setNotes] = useState('');
  const [replyTo, setReplyTo] = useState(null);
  const [drafting, setDrafting] = useState(false);
  const [sending, setSending] = useState(false);
  const [draftMeta, setDraftMeta] = useState(null);

  // Application kit (REQ-11.4)
  const [matches, setMatches] = useState([]);
  const [kitJob, setKitJob] = useState('');
  const [kitTo, setKitTo] = useState('');
  const [kit, setKit] = useState(null);
  const [kitBody, setKitBody] = useState('');
  const [buildingKit, setBuildingKit] = useState(false);
  const [sendingKit, setSendingKit] = useState(false);

  const loadStatus = useCallback(async () => {
    try {
      const { data } = await api.get('/emails/status');
      setGmail(data.gmail || null);
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not read the Gmail connection status.'));
    }
  }, []);

  const loadEmails = useCallback(async () => {
    try {
      const { data } = await api.get('/emails', {
        params: { category: category || undefined, search: search || undefined, page_size: 50 },
      });
      setEmails(data.items || []);
      setCounts(data.counts || { total: 0 });
      setLabels(data.category_labels || {});
    } catch (err) {
      // Not connected yet is an empty state, not an error worth a red banner.
      if (err.response?.status !== 409) {
        setError(apiErrorMessage(err, 'Could not load your emails.'));
      }
    }
  }, [category, search]);

  const loadMatches = useCallback(async () => {
    try {
      const { data } = await api.get('/matches', { params: { page_size: 100 } });
      setMatches(data.matches || []);
    } catch {
      // The kit panel is one feature on this page; a failure to list matched
      // jobs must not stop the inbox from rendering.
      setMatches([]);
    }
  }, []);

  useEffect(() => {
    (async () => {
      await Promise.all([loadStatus(), loadEmails(), loadMatches()]);
      setLoading(false);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (loading) return;
    const t = setTimeout(loadEmails, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [category, search]);

  // The OAuth callback finishes in a new tab and lands on its own page, so
  // refresh the status when this tab regains focus — otherwise the user comes
  // back to a page still saying "not connected".
  useEffect(() => {
    const onFocus = () => loadStatus();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [loadStatus]);

  const handleConnect = async () => {
    setError('');
    try {
      const { data } = await api.get('/emails/oauth/start');
      // A new tab, not a redirect: the user keeps Meridian open, and if they
      // cancel on Google's page they are not stranded on a blank screen.
      window.open(data.auth_url, '_blank', 'noopener');
      setNotice('Approve the permissions in the new tab, then come back to this one.');
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not start the Gmail connection.'));
    }
  };

  const handleDisconnect = async () => {
    if (!window.confirm('Disconnect Gmail? Synced emails stay in Meridian; your Gmail is untouched.')) return;
    setError('');
    try {
      const { data } = await api.delete('/emails/connection');
      setNotice(data.message);
      loadStatus();
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not disconnect.'));
    }
  };

  const handleSync = async () => {
    setSyncing(true);
    setError('');
    setNotice('');
    setSyncResult(null);
    try {
      const { data } = await api.post('/emails/sync', {}, { timeout: GENERATE_TIMEOUT_MS });
      setSyncResult(data);
      await loadEmails();
    } catch (err) {
      setError(apiErrorMessage(err, 'Sync failed.'));
    } finally {
      setSyncing(false);
      loadStatus();
    }
  };

  const openComposer = (seed = {}) => {
    setComposerOpen(true);
    setPreset(seed.preset || 'follow_up');
    setTo(seed.to || '');
    setSubject(seed.subject || '');
    setBodyText('');
    setCompany(seed.company || '');
    setNotes('');
    setReplyTo(seed.replyTo || null);
    setDraftMeta(null);
    setError('');
  };

  const handleDraft = async () => {
    setDrafting(true);
    setError('');
    try {
      const { data } = await api.post(
        '/emails/draft',
        {
          preset,
          company: company || undefined,
          notes: notes || undefined,
          reply_to_email_id: replyTo?.email_id || undefined,
        },
        { timeout: GENERATE_TIMEOUT_MS }
      );
      setSubject(data.subject || subject);
      setBodyText(data.body || '');
      setDraftMeta(data);
      if (data.resume_note) setNotice(data.resume_note);
    } catch (err) {
      setError(apiErrorMessage(err, 'Drafting failed.'));
    } finally {
      setDrafting(false);
    }
  };

  const handleSend = async () => {
    if (!window.confirm(`Send this email to ${to || replyTo?.sender}?`)) return;
    setSending(true);
    setError('');
    try {
      const { data } = await api.post('/emails/send', {
        to: to || undefined,
        subject,
        body: bodyText,
        reply_to_email_id: replyTo?.email_id || undefined,
      });
      setNotice(`Sent to ${data.to}.`);
      setComposerOpen(false);
      loadEmails();
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not send.'));
    } finally {
      setSending(false);
    }
  };

  const handleSaveDraft = async () => {
    setSending(true);
    setError('');
    try {
      await api.post('/emails/save-draft', { to, subject, body: bodyText });
      setNotice('Saved as a draft in your Gmail account.');
      setComposerOpen(false);
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not save the draft.'));
    } finally {
      setSending(false);
    }
  };

  const handleBuildKit = async () => {
    setBuildingKit(true);
    setError('');
    setKit(null);
    try {
      const { data } = await api.post(
        '/emails/application-kit',
        { job_id: Number(kitJob) },
        { timeout: GENERATE_TIMEOUT_MS }
      );
      setKit(data);
      setKitBody(data.cover_letter_text || '');
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not build the application kit.'));
    } finally {
      setBuildingKit(false);
    }
  };

  const handleSendKit = async () => {
    const files = (kit?.attachments || []).length;
    if (
      !window.confirm(
        `Send this application to ${kitTo} with ${files} PDF attachment${files === 1 ? '' : 's'}?`
      )
    ) {
      return;
    }
    setSendingKit(true);
    setError('');
    try {
      const { data } = await api.post(
        '/emails/application-kit/send',
        { job_id: Number(kitJob), to: kitTo, body: kitBody },
        { timeout: GENERATE_TIMEOUT_MS }
      );
      setNotice(
        `Application sent to ${data.to} with ${data.attachments.length} attachments.` +
          (data.history_saved ? ' Saved in Application Studio history as sent.' : '')
      );
      setKit(null);
      setKitBody('');
      loadEmails();
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not send the application.'));
    } finally {
      setSendingKit(false);
    }
  };

  const notConfigured = gmail && gmail.server_configured === false;
  const connected = gmail && gmail.connected;

  return (
    <AppShell>
      <div style={{ maxWidth: '1180px', margin: '0 auto', padding: '0 4px 48px' }}>
        {/* ── Header ──────────────────────────────────────────────── */}
        <div
          style={{
            display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between',
            gap: '16px', flexWrap: 'wrap', marginBottom: '22px',
          }}
        >
          <div>
            <h1
              style={{
                display: 'flex', alignItems: 'center', gap: '11px', margin: 0,
                fontSize: '26px', fontWeight: 800, color: 'var(--text-primary)',
              }}
            >
              <Mail size={25} style={{ color: 'var(--accent-primary)' }} />
              Communication Hub
            </h1>
            <p style={{ margin: '6px 0 0', color: 'var(--text-secondary)', fontSize: '14px' }}>
              Sync your job emails, see them sorted, and reply without leaving Meridian.
            </p>
          </div>

          {connected && (
            <div style={{ display: 'flex', gap: '9px', flexWrap: 'wrap' }}>
              <button onClick={handleSync} disabled={syncing} style={btn('primary')}>
                {syncing ? (
                  <Loader2 size={15} style={{ animation: 'spin 1s linear infinite' }} />
                ) : (
                  <RefreshCw size={15} />
                )}
                {syncing ? 'Syncing…' : 'Sync emails'}
              </button>
              <button onClick={() => openComposer()} style={btn()}>
                <Sparkles size={15} />
                Compose
              </button>
            </div>
          )}
        </div>

        {/* ── Alerts ──────────────────────────────────────────────── */}
        {error && (
          <div
            style={{
              display: 'flex', gap: '10px', alignItems: 'flex-start', padding: '13px 15px',
              marginBottom: '16px', background: 'var(--danger-bg)',
              border: '1px solid var(--danger-border)', borderRadius: '12px',
              color: 'var(--text-primary)', fontSize: '14px', lineHeight: 1.55,
            }}
          >
            <AlertCircle size={17} style={{ color: 'var(--danger)', flexShrink: 0, marginTop: '1px' }} />
            <span style={{ flex: 1 }}>{error}</span>
            <X size={16} style={{ cursor: 'pointer', color: 'var(--text-muted)' }} onClick={() => setError('')} />
          </div>
        )}

        {notice && (
          <div
            style={{
              display: 'flex', gap: '10px', alignItems: 'center', padding: '13px 15px',
              marginBottom: '16px', background: 'var(--success-bg)',
              border: '1px solid var(--success-border)', borderRadius: '12px',
              color: 'var(--text-primary)', fontSize: '14px',
            }}
          >
            <Check size={17} style={{ color: 'var(--success)', flexShrink: 0 }} />
            <span style={{ flex: 1 }}>{notice}</span>
            <X size={16} style={{ cursor: 'pointer', color: 'var(--text-muted)' }} onClick={() => setNotice('')} />
          </div>
        )}

        {loading ? (
          <div style={{ ...panel, textAlign: 'center', padding: '56px 20px' }}>
            <Loader2 size={26} style={{ color: 'var(--accent-primary)', animation: 'spin 1s linear infinite' }} />
            <p style={{ marginTop: '14px', color: 'var(--text-secondary)' }}>Loading…</p>
          </div>
        ) : notConfigured ? (
          <div style={{ ...panel, textAlign: 'center', padding: '44px 24px' }}>
            <AlertCircle size={30} style={{ color: 'var(--warning)' }} />
            <h3 style={{ margin: '14px 0 8px', color: 'var(--text-primary)', fontSize: '17px' }}>
              Gmail is not configured on this server
            </h3>
            <p
              style={{
                color: 'var(--text-secondary)', fontSize: '14px', margin: '0 auto',
                maxWidth: '520px', lineHeight: 1.65,
              }}
            >
              Set <code>GOOGLE_CLIENT_ID</code>, <code>GOOGLE_CLIENT_SECRET</code>,{' '}
              <code>GOOGLE_REDIRECT_URI</code> and <code>TOKEN_ENCRYPTION_KEY</code> in{' '}
              <code>Backend/.env</code>, then restart the backend. Create the OAuth client at
              console.cloud.google.com as a <strong>Web application</strong>.
            </p>
          </div>
        ) : !connected ? (
          <div style={{ ...panel, textAlign: 'center', padding: '44px 24px' }}>
            <Link2
              size={28}
              style={{ color: 'var(--accent-primary)', display: 'block', margin: '0 auto' }}
            />
            <h3 style={{ margin: '14px 0 8px', color: 'var(--text-primary)', fontSize: '17px' }}>
              Connect your Gmail
            </h3>
            <p
              style={{
                color: 'var(--text-secondary)', fontSize: '14px', margin: '0 auto 6px',
                maxWidth: '520px', lineHeight: 1.65,
              }}
            >
              Meridian will read recent job-related emails, sort them by type, and let you reply.
              Your tokens are encrypted before they are stored, and you can disconnect at any time.
            </p>
            <p style={{ color: 'var(--text-muted)', fontSize: '12.5px', margin: '0 auto', maxWidth: '520px' }}>
              Only mail that matches a job-search query is read — not your whole inbox.
            </p>
            <button onClick={handleConnect} style={{ ...btn('primary'), marginTop: '20px' }}>
              <Link2 size={15} />
              Connect Gmail
            </button>
          </div>
        ) : (
          <>
            {/* ── Connection strip ──────────────────────────────── */}
            <div
              style={{
                ...panel, padding: '13px 16px', marginBottom: '18px',
                display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap',
              }}
            >
              <Badge tone="good">
                <Check size={10} />
                CONNECTED
              </Badge>
              {gmail.access_token_expired && gmail.has_refresh_token && (
                <Badge tone="neutral" title="The access token expired; it will refresh automatically.">
                  will refresh
                </Badge>
              )}
              {gmail.has_refresh_token === false && (
                <Badge tone="warn" title="No refresh token stored — the connection expires in about an hour.">
                  reconnect recommended
                </Badge>
              )}
              <span style={{ fontSize: '13px', color: 'var(--text-muted)' }}>
                connected {new Date(gmail.connected_at).toLocaleDateString()}
              </span>
              <button
                onClick={handleDisconnect}
                style={{
                  ...btn(), marginLeft: 'auto', padding: '6px 12px', fontSize: '12.5px',
                  color: 'var(--danger)', borderColor: 'var(--danger-border)',
                }}
              >
                <Unlink size={13} />
                Disconnect
              </button>
            </div>

            {/* ── Sync result ───────────────────────────────────── */}
            {syncResult && (
              <div
                style={{
                  ...panel, padding: '14px 16px', marginBottom: '18px',
                  fontSize: '13.5px', color: 'var(--text-secondary)', lineHeight: 1.6,
                }}
              >
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '6px' }}>
                  <Badge tone="info">{syncResult.found} matched in Gmail</Badge>
                  <Badge tone="neutral">{syncResult.stored} stored</Badge>
                  {syncResult.skipped > 0 && <Badge tone="neutral">{syncResult.skipped} already synced</Badge>}
                  {syncResult.classification_failures > 0 && (
                    <Badge tone="warn">{syncResult.classification_failures} unclassified</Badge>
                  )}
                  {syncResult.is_mock && <Badge tone="warn">MOCK CLASSIFIER</Badge>}
                </div>
                {syncResult.message && <div>{syncResult.message}</div>}
                {syncResult.llm_failed && (
                  <div style={{ color: 'var(--warning)', marginTop: '5px' }}>
                    The classifier was unavailable, so everything was filed as Other. {syncResult.llm_error}
                  </div>
                )}
                {syncResult.account && (
                  <div style={{ color: 'var(--text-muted)', fontSize: '12px', marginTop: '5px' }}>
                    Account: {syncResult.account}
                  </div>
                )}
              </div>
            )}

            {/* ── Application kit (REQ-11.4) ────────────────────── */}
            <div style={{ ...panel, marginBottom: '18px' }}>
              <h3
                style={{
                  display: 'flex', alignItems: 'center', gap: '9px', margin: '0 0 6px',
                  fontSize: '16px', fontWeight: 700, color: 'var(--text-primary)',
                }}
              >
                <Paperclip size={17} style={{ color: 'var(--accent-primary)' }} />
                Email a recruiter an application kit
              </h3>
              <p style={{ margin: '0 0 14px', color: 'var(--text-secondary)', fontSize: '13.5px', lineHeight: 1.6 }}>
                Generates a cover letter and a tailored resume for a matched job, attaches both as
                PDFs, and emails them in one message. You see the full preview before anything is sent.
              </p>

              <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: '12px', alignItems: 'end' }}>
                <div>
                  <label style={label} htmlFor="kit-job">Matched job</label>
                  <select
                    id="kit-job"
                    style={input}
                    value={kitJob}
                    onChange={(ev) => {
                      setKitJob(ev.target.value);
                      setKit(null);
                    }}
                  >
                    <option value="">Select a job…</option>
                    {matches.map((m) => (
                      <option key={m.job_id} value={m.job_id}>
                        {Math.round(m.match_score)}% — {m.title}
                        {m.company ? ` · ${m.company}` : ''}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label style={label} htmlFor="kit-to">Recruiter email</label>
                  <input
                    id="kit-to"
                    style={input}
                    placeholder="hiring@company.com"
                    value={kitTo}
                    onChange={(ev) => setKitTo(ev.target.value)}
                  />
                </div>
              </div>

              {matches.length === 0 && (
                <p style={{ margin: '12px 0 0', fontSize: '12.5px', color: 'var(--text-muted)' }}>
                  No matched jobs yet. Run job matching on the Jobs page first — the kit is built
                  from a job's match data.
                </p>
              )}

              <button
                onClick={handleBuildKit}
                disabled={buildingKit || !kitJob}
                style={{
                  ...btn('primary'), marginTop: '14px',
                  opacity: buildingKit || !kitJob ? 0.55 : 1,
                }}
              >
                {buildingKit ? (
                  <Loader2 size={15} style={{ animation: 'spin 1s linear infinite' }} />
                ) : (
                  <Sparkles size={15} />
                )}
                {buildingKit ? 'Generating both documents…' : 'Generate preview'}
              </button>

              <p style={{ margin: '9px 0 0', fontSize: '11.5px', color: 'var(--text-muted)', lineHeight: 1.6 }}>
                Costs two AI requests to preview, and two more to send — the server regenerates the
                PDFs at send time rather than trusting what the browser posts back.
              </p>

              {kit && (
                <div
                  style={{
                    marginTop: '16px', paddingTop: '16px',
                    borderTop: '1px solid var(--border-color)',
                  }}
                >
                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '12px' }}>
                    <Badge tone="warn">NOT SENT</Badge>
                    {kit.is_mock && <Badge tone="warn">MOCK OUTPUT</Badge>}
                    {kit.attachments?.map((a) => (
                      <Badge key={a.filename} tone="info" title={`${(a.size_bytes / 1024).toFixed(0)} KB`}>
                        <Paperclip size={10} />
                        {a.filename}
                      </Badge>
                    ))}
                  </div>

                  {(kit.missing_contact_fields || []).length > 0 && (
                    <div
                      style={{
                        display: 'flex', gap: '10px', padding: '12px 14px', marginBottom: '12px',
                        background: 'var(--warning-bg)', border: '1px solid var(--warning-border)',
                        borderRadius: '10px', fontSize: '13px', color: 'var(--text-secondary)',
                      }}
                    >
                      <AlertCircle size={16} style={{ color: 'var(--warning)', flexShrink: 0, marginTop: '1px' }} />
                      <div>
                        <strong style={{ color: 'var(--warning)' }}>
                          The resume PDF is missing{' '}
                          {kit.missing_contact_fields
                            .map((f) => f.replace(/_/g, ' ').replace('full name', 'name'))
                            .join(', ')}
                          .
                        </strong>{' '}
                        Applicant tracking systems read those from the top of the resume. Add them on
                        your <a href="/profile" style={{ color: 'var(--accent-primary)' }}>Profile</a> and
                        regenerate before sending.
                      </div>
                    </div>
                  )}

                  <label style={label}>Email body (the cover letter, editable)</label>
                  <textarea
                    value={kitBody}
                    onChange={(ev) => setKitBody(ev.target.value)}
                    spellCheck
                    style={{ ...input, minHeight: '200px', resize: 'vertical', lineHeight: 1.7 }}
                  />
                  <PlaceholderNotice text={kitBody} />

                  <details style={{ marginTop: '12px' }}>
                    <summary
                      style={{
                        cursor: 'pointer', fontSize: '13px', color: 'var(--accent-primary)',
                        fontWeight: 600, marginBottom: '8px',
                      }}
                    >
                      Preview the tailored resume PDF content
                    </summary>
                    <pre
                      style={{
                        whiteSpace: 'pre-wrap', wordWrap: 'break-word', margin: '8px 0 0',
                        padding: '14px', background: 'var(--bg-input)',
                        border: '1px solid var(--border-color)', borderRadius: '10px',
                        color: 'var(--text-primary)', fontSize: '12.5px', lineHeight: 1.65,
                        maxHeight: '320px', overflowY: 'auto', fontFamily: 'ui-monospace, monospace',
                      }}
                    >
                      {kit.tailored_resume_text}
                    </pre>
                  </details>

                  <div style={{ display: 'flex', gap: '9px', flexWrap: 'wrap', marginTop: '14px' }}>
                    <button
                      onClick={handleSendKit}
                      disabled={sendingKit || !kitTo.trim() || !kitBody.trim()}
                      style={{
                        ...btn('primary'),
                        opacity: sendingKit || !kitTo.trim() || !kitBody.trim() ? 0.55 : 1,
                      }}
                    >
                      {sendingKit ? (
                        <Loader2 size={15} style={{ animation: 'spin 1s linear infinite' }} />
                      ) : (
                        <Send size={15} />
                      )}
                      Send with 2 PDF attachments
                    </button>
                    <button onClick={() => setKit(null)} style={btn()}>
                      Discard
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* ── Filters ───────────────────────────────────────── */}
            <div style={{ ...panel, marginBottom: '18px' }}>
              <div
                style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                  gap: '12px', flexWrap: 'wrap', marginBottom: '14px',
                }}
              >
                <h3
                  style={{
                    display: 'flex', alignItems: 'center', gap: '9px', margin: 0,
                    fontSize: '16px', fontWeight: 700, color: 'var(--text-primary)',
                  }}
                >
                  <InboxIcon size={17} style={{ color: 'var(--accent-primary)' }} />
                  Emails
                  <span style={{ color: 'var(--text-muted)', fontWeight: 600, fontSize: '14px' }}>
                    ({counts.total || 0})
                  </span>
                </h3>

                <div style={{ display: 'flex', gap: '7px', flexWrap: 'wrap' }}>
                  {Object.entries(CATEGORY_STYLE).map(([id, style]) => (
                    <button
                      key={id}
                      onClick={() => setCategory(category === id ? '' : id)}
                      style={{
                        ...btn(),
                        padding: '6px 11px', fontSize: '12.5px',
                        borderColor: category === id ? 'var(--accent-primary)' : 'var(--border-color)',
                        color: category === id ? 'var(--accent-primary)' : 'var(--text-secondary)',
                      }}
                    >
                      {labels[id] || style.label} {counts[id] ? `(${counts[id]})` : ''}
                    </button>
                  ))}
                </div>
              </div>

              <div style={{ position: 'relative', marginBottom: '14px' }}>
                <Search
                  size={15}
                  style={{
                    position: 'absolute', left: '12px', top: '50%',
                    transform: 'translateY(-50%)', color: 'var(--text-muted)',
                  }}
                />
                <input
                  style={{ ...input, paddingLeft: '35px' }}
                  placeholder="Search by subject, sender or company…"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>

              {emails.length === 0 ? (
                <p
                  style={{
                    textAlign: 'center', padding: '34px 18px', color: 'var(--text-muted)',
                    fontSize: '14px', margin: 0, lineHeight: 1.6,
                  }}
                >
                  {search || category
                    ? 'Nothing matches those filters.'
                    : 'No emails synced yet. Press "Sync emails" to pull in recent job mail.'}
                </p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '9px' }}>
                  {emails.map((e) => {
                    const style = CATEGORY_STYLE[e.category] || CATEGORY_STYLE.other;
                    return (
                      <div
                        key={e.email_id}
                        style={{
                          padding: '13px 15px', background: 'var(--bg-input)',
                          border: '1px solid var(--border-color)', borderRadius: '12px',
                        }}
                      >
                        <div
                          style={{
                            display: 'flex', alignItems: 'center', gap: '8px',
                            flexWrap: 'wrap', marginBottom: '6px',
                          }}
                        >
                          <Badge tone={style.tone}>{labels[e.category] || style.label}</Badge>
                          {e.direction === 'outbound' && <Badge tone="info">SENT</Badge>}
                          {e.company_name && (
                            <strong style={{ color: 'var(--text-primary)', fontSize: '13.5px' }}>
                              {e.company_name}
                            </strong>
                          )}
                          {e.linked_proposal_id && (
                            <Badge
                              tone="info"
                              title={`Possibly related to your saved application for ${e.linked_job_title}`}
                            >
                              <Link2 size={10} />
                              {e.linked_job_title}
                            </Badge>
                          )}
                          <span style={{ marginLeft: 'auto', fontSize: '12px', color: 'var(--text-muted)' }}>
                            {e.message_date ? new Date(e.message_date).toLocaleDateString() : ''}
                          </span>
                        </div>

                        <div style={{ color: 'var(--text-primary)', fontSize: '14px', fontWeight: 600 }}>
                          {e.subject || '(no subject)'}
                        </div>
                        <div style={{ color: 'var(--text-muted)', fontSize: '12.5px', marginTop: '2px' }}>
                          {e.direction === 'outbound' ? `to ${e.recipient}` : e.sender}
                        </div>

                        {e.summary && (
                          <p
                            style={{
                              margin: '8px 0 0', color: 'var(--text-secondary)',
                              fontSize: '13px', lineHeight: 1.6,
                            }}
                          >
                            {e.summary}
                          </p>
                        )}

                        <div style={{ display: 'flex', gap: '8px', marginTop: '10px', flexWrap: 'wrap' }}>
                          <button
                            onClick={() => setViewing(e)}
                            style={{ ...btn(), padding: '5px 11px', fontSize: '12.5px' }}
                          >
                            Open
                          </button>
                          {e.direction === 'inbound' && (
                            <button
                              onClick={() =>
                                openComposer({
                                  preset: 'reply',
                                  to: e.sender,
                                  subject: /^re:/i.test(e.subject || '') ? e.subject : `Re: ${e.subject || ''}`,
                                  company: e.company_name || '',
                                  replyTo: e,
                                })
                              }
                              style={{ ...btn(), padding: '5px 11px', fontSize: '12.5px' }}
                            >
                              <Reply size={13} />
                              Reply
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        )}

        {/* ── Email viewer ──────────────────────────────────────── */}
        {viewing && (
          <div
            onClick={() => setViewing(null)}
            style={{
              position: 'fixed', inset: 0, background: 'rgba(3,6,16,0.76)',
              backdropFilter: 'blur(4px)', zIndex: 200, display: 'flex',
              alignItems: 'center', justifyContent: 'center', padding: '24px',
            }}
          >
            <div
              onClick={(ev) => ev.stopPropagation()}
              style={{
                ...panel, maxWidth: '760px', width: '100%', maxHeight: '86vh',
                overflowY: 'auto', background: 'var(--bg-elevated)',
              }}
            >
              <div
                style={{
                  display: 'flex', alignItems: 'flex-start',
                  justifyContent: 'space-between', gap: '12px', marginBottom: '14px',
                }}
              >
                <div>
                  <h3 style={{ margin: 0, fontSize: '17px', color: 'var(--text-primary)' }}>
                    {viewing.subject || '(no subject)'}
                  </h3>
                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '8px' }}>
                    <Badge tone={(CATEGORY_STYLE[viewing.category] || CATEGORY_STYLE.other).tone}>
                      {labels[viewing.category] || viewing.category}
                    </Badge>
                    {viewing.company_name && <Badge tone="neutral">{viewing.company_name}</Badge>}
                  </div>
                  <div style={{ color: 'var(--text-muted)', fontSize: '12.5px', marginTop: '8px' }}>
                    {viewing.direction === 'outbound' ? `to ${viewing.recipient}` : `from ${viewing.sender}`}
                    {viewing.message_date ? ` · ${new Date(viewing.message_date).toLocaleString()}` : ''}
                  </div>
                </div>
                <X
                  size={20}
                  style={{ cursor: 'pointer', color: 'var(--text-muted)', flexShrink: 0 }}
                  onClick={() => setViewing(null)}
                />
              </div>

              <pre
                style={{
                  whiteSpace: 'pre-wrap', wordWrap: 'break-word', margin: 0,
                  padding: '15px', background: 'var(--bg-input)',
                  border: '1px solid var(--border-color)', borderRadius: '10px',
                  color: 'var(--text-primary)', fontSize: '13.5px', lineHeight: 1.7,
                  fontFamily: 'inherit',
                }}
              >
                {viewing.body || viewing.snippet || '(no content)'}
              </pre>

              {viewing.direction === 'inbound' && (
                <button
                  onClick={() => {
                    const e = viewing;
                    setViewing(null);
                    openComposer({
                      preset: 'reply',
                      to: e.sender,
                      subject: /^re:/i.test(e.subject || '') ? e.subject : `Re: ${e.subject || ''}`,
                      company: e.company_name || '',
                      replyTo: e,
                    });
                  }}
                  style={{ ...btn('primary'), marginTop: '14px' }}
                >
                  <Reply size={15} />
                  Reply with AI
                </button>
              )}
            </div>
          </div>
        )}

        {/* ── Composer ──────────────────────────────────────────── */}
        {composerOpen && (
          <div
            onClick={() => !sending && !drafting && setComposerOpen(false)}
            style={{
              position: 'fixed', inset: 0, background: 'rgba(3,6,16,0.76)',
              backdropFilter: 'blur(4px)', zIndex: 210, display: 'flex',
              alignItems: 'center', justifyContent: 'center', padding: '24px',
            }}
          >
            <div
              onClick={(ev) => ev.stopPropagation()}
              style={{
                ...panel, maxWidth: '780px', width: '100%', maxHeight: '90vh',
                overflowY: 'auto', background: 'var(--bg-elevated)',
              }}
            >
              <div
                style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                  gap: '12px', marginBottom: '16px',
                }}
              >
                <h3
                  style={{
                    display: 'flex', alignItems: 'center', gap: '9px', margin: 0,
                    fontSize: '17px', color: 'var(--text-primary)',
                  }}
                >
                  <Send size={17} style={{ color: 'var(--accent-primary)' }} />
                  {replyTo ? 'Reply' : 'Compose'}
                </h3>
                <X
                  size={20}
                  style={{ cursor: 'pointer', color: 'var(--text-muted)' }}
                  onClick={() => setComposerOpen(false)}
                />
              </div>

              {replyTo && (
                <div
                  style={{
                    padding: '11px 14px', marginBottom: '14px', fontSize: '12.5px',
                    background: 'var(--bg-input)', border: '1px solid var(--border-color)',
                    borderRadius: '10px', color: 'var(--text-muted)', lineHeight: 1.6,
                  }}
                >
                  Replying to <strong style={{ color: 'var(--text-secondary)' }}>{replyTo.sender}</strong>
                  {' — '}
                  {replyTo.subject}
                </div>
              )}

              {!replyTo && (
                <div style={{ marginBottom: '14px' }}>
                  <label style={label}>What kind of email?</label>
                  <div style={{ display: 'flex', gap: '7px', flexWrap: 'wrap' }}>
                    {PRESETS.map((p) => (
                      <button
                        key={p.id}
                        onClick={() => setPreset(p.id)}
                        style={{
                          ...btn(preset === p.id ? 'primary' : 'ghost'),
                          padding: '6px 12px', fontSize: '12.5px',
                          borderColor: preset === p.id ? 'transparent' : 'var(--border-color)',
                        }}
                      >
                        {p.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px', marginBottom: '12px' }}>
                <div>
                  <label style={label} htmlFor="compose-to">To</label>
                  <input
                    id="compose-to"
                    style={input}
                    placeholder="recruiter@company.com"
                    value={to}
                    onChange={(ev) => setTo(ev.target.value)}
                  />
                </div>
                <div>
                  <label style={label} htmlFor="compose-company">Company (optional)</label>
                  <input
                    id="compose-company"
                    style={input}
                    placeholder="Acme Corp"
                    value={company}
                    onChange={(ev) => setCompany(ev.target.value)}
                  />
                </div>
              </div>

              <div style={{ marginBottom: '12px' }}>
                <label style={label} htmlFor="compose-notes">
                  Anything the AI should know? (optional)
                </label>
                <input
                  id="compose-notes"
                  style={input}
                  placeholder="e.g. they asked for my availability next week"
                  value={notes}
                  onChange={(ev) => setNotes(ev.target.value)}
                />
              </div>

              <button
                onClick={handleDraft}
                disabled={drafting}
                style={{ ...btn('primary'), width: '100%', marginBottom: '14px' }}
              >
                {drafting ? (
                  <Loader2 size={15} style={{ animation: 'spin 1s linear infinite' }} />
                ) : (
                  <Sparkles size={15} />
                )}
                {drafting ? 'Drafting…' : 'Draft with AI'}
              </button>

              <div style={{ marginBottom: '12px' }}>
                <label style={label} htmlFor="compose-subject">Subject</label>
                <input
                  id="compose-subject"
                  style={input}
                  value={subject}
                  onChange={(ev) => setSubject(ev.target.value)}
                />
              </div>

              <div>
                <label style={label} htmlFor="compose-body">
                  Message
                  {draftMeta && (
                    <span style={{ marginLeft: '8px', textTransform: 'none', letterSpacing: 0 }}>
                      {draftMeta.is_mock ? (
                        <Badge tone="warn">MOCK DRAFT</Badge>
                      ) : (
                        <Badge tone="neutral">{draftMeta.model_used}</Badge>
                      )}
                    </span>
                  )}
                </label>
                <textarea
                  id="compose-body"
                  value={bodyText}
                  onChange={(ev) => setBodyText(ev.target.value)}
                  spellCheck
                  style={{ ...input, minHeight: '240px', resize: 'vertical', lineHeight: 1.7 }}
                />
              </div>

              <PlaceholderNotice text={bodyText} />

              <div style={{ display: 'flex', gap: '9px', flexWrap: 'wrap', marginTop: '14px' }}>
                <button
                  onClick={handleSend}
                  disabled={sending || !bodyText.trim()}
                  style={{ ...btn('primary'), opacity: sending || !bodyText.trim() ? 0.55 : 1 }}
                >
                  {sending ? (
                    <Loader2 size={15} style={{ animation: 'spin 1s linear infinite' }} />
                  ) : (
                    <Send size={15} />
                  )}
                  Send
                </button>
                <button onClick={handleSaveDraft} disabled={sending || !bodyText.trim()} style={btn()}>
                  <Save size={15} />
                  Save as Gmail draft
                </button>
                <button onClick={() => setComposerOpen(false)} style={btn()}>
                  Cancel
                </button>
              </div>

              <p style={{ margin: '12px 0 0', fontSize: '12px', color: 'var(--text-muted)', lineHeight: 1.6 }}>
                Nothing is sent until you press Send, and you will be asked to confirm the recipient.
              </p>
            </div>
          </div>
        )}
      </div>
    </AppShell>
  );
};

export default Inbox;
