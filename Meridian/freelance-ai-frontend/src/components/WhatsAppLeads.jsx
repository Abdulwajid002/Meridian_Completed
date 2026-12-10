import React, { useState, useEffect, useCallback, useRef } from 'react';
import api, { apiErrorMessage } from '../services/api';
import {
  MessageSquare, Loader2, RefreshCw, Unlink, AlertCircle, Check, X, Search,
  Phone, Mail, Sparkles, Info, Send, ShieldCheck,
} from 'lucide-react';

/**
 * WhatsApp job leads (Module 8 — SRS 4.12).
 *
 * A section on the Jobs page, as SRS 4.12.2 step 1 specifies: "The user opens
 * the WhatsApp section on the Jobs page and clicks Connect".
 *
 * Built as its own component rather than inline so Jobs.jsx needs a one-line
 * change, and so the polling and session state stay contained.
 */

const POLL_MS = 3000;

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

const WhatsAppLeads = () => {
  const [wa, setWa] = useState(null);
  const [leads, setLeads] = useState([]);
  const [stats, setStats] = useState(null);
  const [chats, setChats] = useState([]);
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState(false);

  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [testText, setTestText] = useState('');
  const [matching, setMatching] = useState(null);

  const pollRef = useRef(null);
  const sectionRef = useRef(null);

  /**
   * Open and scroll to this section when the URL carries #whatsapp.
   *
   * The sidebar's "WhatsApp Leads" entry links to /jobs#whatsapp rather than a
   * route of its own, because SRS 4.12.2 places the feature on the Jobs page.
   * Without this the link would land the user at the top of a long job list
   * with the section still collapsed somewhere below, which is worse than no
   * link at all.
   *
   * Listens for hashchange too: clicking the sidebar entry while already on
   * /jobs changes the hash without remounting anything.
   */
  useEffect(() => {
    const openFromHash = () => {
      if (window.location.hash !== '#whatsapp') return;
      setOpen(true);
      // After the panel expands, so the scroll lands on the right place.
      setTimeout(() => {
        sectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 60);
    };

    openFromHash();
    window.addEventListener('hashchange', openFromHash);
    return () => window.removeEventListener('hashchange', openFromHash);
  }, []);

  const loadStatus = useCallback(async () => {
    try {
      const { data } = await api.get('/whatsapp/status');
      setWa(data.whatsapp || null);
      return data.whatsapp;
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not read the WhatsApp status.'));
      return null;
    }
  }, []);

  const loadLeads = useCallback(async () => {
    try {
      const { data } = await api.get('/whatsapp/leads', {
        params: { search: search || undefined, page_size: 50 },
      });
      setLeads(data.items || []);
      setStats(data.stats || null);
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not load the leads.'));
    }
  }, [search]);

  useEffect(() => {
    (async () => {
      await Promise.all([loadStatus(), loadLeads()]);
      setLoading(false);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (loading) return;
    const t = setTimeout(loadLeads, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search]);

  // Poll while a session is starting or showing a QR code. The QR has to
  // appear without the user refreshing, and polling stops as soon as the
  // session settles so an idle page is not hitting the API for ever.
  useEffect(() => {
    const transient = wa && ['starting', 'qr', 'authenticated'].includes(wa.status);

    if (transient && !pollRef.current) {
      pollRef.current = setInterval(async () => {
        const next = await loadStatus();
        if (next && next.status === 'ready') {
          setNotice('WhatsApp connected. Meridian is now watching for job posts.');
          loadLeads();
        }
      }, POLL_MS);
    }

    if (!transient && pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }

    return () => {
      if (pollRef.current && !transient) {
        clearInterval(pollRef.current);
        pollRef.current = null;
      }
    };
  }, [wa, loadStatus, loadLeads]);

  useEffect(() => () => clearInterval(pollRef.current), []);

  const handleConnect = async () => {
    setBusy('connect');
    setError('');
    setNotice('');
    try {
      const { data } = await api.post('/whatsapp/connect', {});
      setNotice(data.message || 'Starting the session…');
      await loadStatus();
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not start the WhatsApp session.'));
    } finally {
      setBusy('');
    }
  };

  const handleDisconnect = async () => {
    if (!window.confirm('Disconnect WhatsApp? Connecting again will need a new QR scan.')) return;
    setBusy('disconnect');
    setError('');
    try {
      const { data } = await api.delete('/whatsapp/session');
      setNotice(data.message);
      setChats([]);
      await loadStatus();
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not disconnect.'));
    } finally {
      setBusy('');
    }
  };

  const handleLoadChats = async () => {
    setBusy('chats');
    setError('');
    try {
      const { data } = await api.get('/whatsapp/chats');
      setChats(data.chats || []);
      if ((data.chats || []).length === 0) {
        setNotice('No groups or channels found on this account.');
      }
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not list the chats.'));
    } finally {
      setBusy('');
    }
  };

  const toggleMonitored = async (chatId) => {
    const current = chats.filter((c) => c.monitored).map((c) => c.id);
    const next = current.includes(chatId)
      ? current.filter((c) => c !== chatId)
      : [...current, chatId];
    try {
      await api.put('/whatsapp/chats/monitored', { monitored_chats: next });
      setChats((cs) => cs.map((c) => (c.id === chatId ? { ...c, monitored: !c.monitored } : c)));
      loadStatus();
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not change which chats are watched.'));
    }
  };

  const handleTestIngest = async () => {
    if (!testText.trim()) return;
    setBusy('ingest');
    setError('');
    setNotice('');
    try {
      const { data } = await api.post('/whatsapp/ingest-test', { text: testText });
      const outcomes = {
        lead: 'Saved as a job lead.',
        not_a_job: `Not a job post — ${data.reason}`,
        filtered: `Filtered before the AI — ${data.reason}`,
        duplicate: 'Already seen; ignored as a duplicate.',
        pending: `Could not extract yet — ${data.reason}`,
      };
      setNotice(outcomes[data.outcome] || data.outcome);
      setTestText('');
      loadLeads();
      loadStatus();
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not process that message.'));
    } finally {
      setBusy('');
    }
  };

  const handleMatch = async (lead) => {
    setMatching(lead.id);
    setError('');
    try {
      await api.post(`/whatsapp/leads/${lead.id}/match`, {}, { timeout: 180000 });
      setNotice(`Matched "${lead.title}" against your active resume.`);
      loadLeads();
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not match that lead.'));
    } finally {
      setMatching(null);
    }
  };

  const connected = wa && wa.connected;
  const showQr = wa && wa.status === 'qr' && wa.qr;

  return (
    <div id="whatsapp" ref={sectionRef} style={{ ...panel, marginBottom: '20px', scrollMarginTop: '16px' }}>
      <div
        style={{
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          gap: '12px', flexWrap: 'wrap', cursor: 'pointer',
        }}
        onClick={() => setOpen((o) => !o)}
      >
        <h3
          style={{
            display: 'flex', alignItems: 'center', gap: '9px', margin: 0,
            fontSize: '16px', fontWeight: 700, color: 'var(--text-primary)',
          }}
        >
          <MessageSquare size={17} style={{ color: 'var(--accent-primary)' }} />
          WhatsApp job leads
          {connected ? <Badge tone="good"><Check size={10} />CONNECTED</Badge> : <Badge tone="neutral">NOT CONNECTED</Badge>}
          {stats?.leads > 0 && <Badge tone="info">{stats.leads} leads</Badge>}
        </h3>
        <span style={{ fontSize: '13px', color: 'var(--text-muted)' }}>
          {open ? 'Hide' : 'Show'}
        </span>
      </div>

      {open && (
        <div style={{ marginTop: '16px' }}>
          {error && (
            <div
              style={{
                display: 'flex', gap: '10px', alignItems: 'flex-start', padding: '12px 14px',
                marginBottom: '14px', background: 'var(--danger-bg)',
                border: '1px solid var(--danger-border)', borderRadius: '10px',
                color: 'var(--text-primary)', fontSize: '13.5px', lineHeight: 1.55,
              }}
            >
              <AlertCircle size={16} style={{ color: 'var(--danger)', flexShrink: 0, marginTop: '1px' }} />
              <span style={{ flex: 1 }}>{error}</span>
              <X size={15} style={{ cursor: 'pointer', color: 'var(--text-muted)' }} onClick={() => setError('')} />
            </div>
          )}

          {notice && (
            <div
              style={{
                display: 'flex', gap: '10px', alignItems: 'center', padding: '12px 14px',
                marginBottom: '14px', background: 'var(--success-bg)',
                border: '1px solid var(--success-border)', borderRadius: '10px',
                color: 'var(--text-primary)', fontSize: '13.5px',
              }}
            >
              <Check size={16} style={{ color: 'var(--success)', flexShrink: 0 }} />
              <span style={{ flex: 1 }}>{notice}</span>
              <X size={15} style={{ cursor: 'pointer', color: 'var(--text-muted)' }} onClick={() => setNotice('')} />
            </div>
          )}

          {loading ? (
            <div style={{ textAlign: 'center', padding: '28px' }}>
              <Loader2 size={22} style={{ color: 'var(--accent-primary)', animation: 'spin 1s linear infinite' }} />
            </div>
          ) : (
            <>
              {/* Read-only guarantee, stated where the user can see it. */}
              <div
                style={{
                  display: 'flex', gap: '10px', padding: '12px 14px', marginBottom: '14px',
                  background: 'var(--bg-input)', border: '1px solid var(--border-color)',
                  borderRadius: '10px', fontSize: '12.5px', color: 'var(--text-muted)',
                  lineHeight: 1.6,
                }}
              >
                <ShieldCheck size={16} style={{ color: 'var(--success)', flexShrink: 0, marginTop: '1px' }} />
                <div>
                  <strong style={{ color: 'var(--text-secondary)' }}>Read-only.</strong>{' '}
                  Meridian never sends a WhatsApp message — every sending method is disabled in code,
                  not just left unused. Only group and channel messages are read; one-to-one chats are
                  ignored entirely.
                  <div style={{ marginTop: '5px', color: 'var(--warning)' }}>
                    This uses an unofficial library. Use a secondary number, not your main one —
                    WhatsApp can ban a number for automated access.
                  </div>
                </div>
              </div>

              {/* Session */}
              {!connected && !showQr && (
                <div style={{ display: 'flex', gap: '9px', flexWrap: 'wrap', marginBottom: '14px' }}>
                  <button onClick={handleConnect} disabled={busy === 'connect'} style={btn('primary')}>
                    {busy === 'connect' ? (
                      <Loader2 size={15} style={{ animation: 'spin 1s linear infinite' }} />
                    ) : (
                      <MessageSquare size={15} />
                    )}
                    Connect WhatsApp
                  </button>
                  {wa?.status === 'starting' && (
                    <span style={{ fontSize: '13px', color: 'var(--text-muted)', alignSelf: 'center' }}>
                      Starting Chrome and loading WhatsApp Web…
                    </span>
                  )}
                </div>
              )}

              {showQr && (
                <div
                  style={{
                    textAlign: 'center', padding: '20px', marginBottom: '14px',
                    background: 'var(--bg-input)', border: '1px solid var(--border-color)',
                    borderRadius: '12px',
                  }}
                >
                  <p style={{ margin: '0 0 14px', fontSize: '14px', color: 'var(--text-secondary)' }}>
                    Open WhatsApp on your phone → <strong>Linked devices</strong> → <strong>Link a device</strong>,
                    then scan this:
                  </p>
                  <img
                    src={wa.qr}
                    alt="WhatsApp QR code"
                    style={{ width: '260px', height: '260px', borderRadius: '10px', background: '#fff', padding: '8px' }}
                  />
                  <p style={{ margin: '12px 0 0', fontSize: '12px', color: 'var(--text-muted)' }}>
                    The code refreshes automatically. This page is watching for the scan.
                  </p>
                </div>
              )}

              {wa?.last_error && !connected && (
                <div
                  style={{
                    padding: '12px 14px', marginBottom: '14px', fontSize: '12.5px',
                    background: 'var(--warning-bg)', border: '1px solid var(--warning-border)',
                    borderRadius: '10px', color: 'var(--text-secondary)', lineHeight: 1.6,
                  }}
                >
                  {wa.last_error}
                </div>
              )}

              {connected && (
                <>
                  <div
                    style={{
                      display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap',
                      marginBottom: '14px', fontSize: '13px', color: 'var(--text-muted)',
                    }}
                  >
                    {wa.me?.pushname && (
                      <span style={{ color: 'var(--text-secondary)' }}>{wa.me.pushname}</span>
                    )}
                    {wa.me?.number && <Badge tone="neutral">{wa.me.number}</Badge>}
                    <Badge tone={wa.monitoring_all ? 'neutral' : 'info'}>
                      {wa.monitoring_all
                        ? 'watching all groups'
                        : `watching ${wa.monitored_chats.length} chat(s)`}
                    </Badge>
                    <button
                      onClick={handleLoadChats}
                      disabled={busy === 'chats'}
                      style={{ ...btn(), padding: '5px 11px', fontSize: '12.5px' }}
                    >
                      {busy === 'chats' ? (
                        <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} />
                      ) : (
                        <RefreshCw size={13} />
                      )}
                      Choose chats
                    </button>
                    <button
                      onClick={handleDisconnect}
                      disabled={busy === 'disconnect'}
                      style={{
                        ...btn(), marginLeft: 'auto', padding: '5px 11px', fontSize: '12.5px',
                        color: 'var(--danger)', borderColor: 'var(--danger-border)',
                      }}
                    >
                      <Unlink size={13} />
                      Disconnect
                    </button>
                  </div>

                  {wa.counters && (
                    <div style={{ display: 'flex', gap: '7px', flexWrap: 'wrap', marginBottom: '14px' }}>
                      <Badge tone="neutral">{wa.counters.seen} messages seen</Badge>
                      <Badge tone="neutral">{wa.counters.filtered} filtered</Badge>
                      <Badge tone="neutral">{wa.counters.duplicates} duplicates</Badge>
                      <Badge tone="neutral">{wa.counters.not_a_job} not jobs</Badge>
                      <Badge tone="good">{wa.counters.leads} leads</Badge>
                      {wa.counters.pending > 0 && <Badge tone="warn">{wa.counters.pending} pending</Badge>}
                    </div>
                  )}

                  {chats.length > 0 && (
                    <div
                      style={{
                        padding: '13px 15px', marginBottom: '14px', maxHeight: '240px',
                        overflowY: 'auto', background: 'var(--bg-input)',
                        border: '1px solid var(--border-color)', borderRadius: '10px',
                      }}
                    >
                      <div style={{ ...label, marginBottom: '10px' }}>
                        Groups and channels ({chats.length}) — tick the ones to watch
                      </div>
                      {chats.map((c) => (
                        <label
                          key={c.id}
                          style={{
                            display: 'flex', alignItems: 'center', gap: '9px',
                            padding: '6px 0', fontSize: '13px', color: 'var(--text-secondary)',
                            cursor: 'pointer',
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={Boolean(c.monitored)}
                            onChange={() => toggleMonitored(c.id)}
                          />
                          <span style={{ flex: 1 }}>{c.name}</span>
                          {c.participants && (
                            <span style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                              {c.participants} members
                            </span>
                          )}
                        </label>
                      ))}
                      <p style={{ margin: '10px 0 0', fontSize: '11.5px', color: 'var(--text-muted)', lineHeight: 1.55 }}>
                        Nothing ticked means every group is watched, filtered by job keywords.
                      </p>
                    </div>
                  )}
                </>
              )}

              {/* Manual ingestion — works with or without a session */}
              <div style={{ marginBottom: '16px' }}>
                <label style={label} htmlFor="wa-test">
                  Paste a job post to process it now
                </label>
                <textarea
                  id="wa-test"
                  value={testText}
                  onChange={(e) => setTestText(e.target.value)}
                  placeholder="Hiring React developer, remote, send CV to hr@company.pk or whatsapp 0300-1234567"
                  style={{ ...input, minHeight: '84px', resize: 'vertical', lineHeight: 1.6 }}
                />
                <div style={{ display: 'flex', gap: '9px', alignItems: 'center', marginTop: '9px', flexWrap: 'wrap' }}>
                  <button
                    onClick={handleTestIngest}
                    disabled={busy === 'ingest' || !testText.trim()}
                    style={{ ...btn(), opacity: busy === 'ingest' || !testText.trim() ? 0.55 : 1 }}
                  >
                    {busy === 'ingest' ? (
                      <Loader2 size={15} style={{ animation: 'spin 1s linear infinite' }} />
                    ) : (
                      <Send size={15} />
                    )}
                    Process this message
                  </button>
                  <span style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                    Same pipeline a real message goes through. Costs one AI request.
                  </span>
                </div>
              </div>

              {/* Leads */}
              <div style={{ position: 'relative', marginBottom: '12px' }}>
                <Search
                  size={15}
                  style={{
                    position: 'absolute', left: '12px', top: '50%',
                    transform: 'translateY(-50%)', color: 'var(--text-muted)',
                  }}
                />
                <input
                  style={{ ...input, paddingLeft: '35px' }}
                  placeholder="Search leads by title, company or text…"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>

              {leads.length === 0 ? (
                <p
                  style={{
                    textAlign: 'center', padding: '26px 16px', color: 'var(--text-muted)',
                    fontSize: '13.5px', margin: 0, lineHeight: 1.6,
                  }}
                >
                  {search
                    ? 'No leads match that search.'
                    : 'No leads yet. Connect WhatsApp, or paste a job post above to try the pipeline.'}
                </p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '9px' }}>
                  {leads.map((l) => (
                    <div
                      key={l.id}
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
                        {l.match_score !== null && (
                          <Badge tone={l.match_score >= 60 ? 'good' : 'neutral'}>
                            {Math.round(l.match_score)}% match
                          </Badge>
                        )}
                        <strong style={{ color: 'var(--text-primary)', fontSize: '14px' }}>
                          {l.title}
                        </strong>
                        {l.company && (
                          <span style={{ color: 'var(--text-secondary)', fontSize: '13px' }}>
                            · {l.company}
                          </span>
                        )}
                        {l.location && <Badge tone="neutral">{l.location}</Badge>}
                        {l.budget && !String(l.budget).startsWith('not-a-job') && (
                          <Badge tone="info">{l.budget}</Badge>
                        )}
                      </div>

                      {(l.skills || []).length > 0 && (
                        <div style={{ display: 'flex', gap: '5px', flexWrap: 'wrap', marginBottom: '8px' }}>
                          {l.skills.slice(0, 8).map((s) => (
                            <Badge key={s} tone="neutral">{s}</Badge>
                          ))}
                        </div>
                      )}

                      {/* A WhatsApp lead has no apply link, so the contact IS the
                          action. Shown prominently rather than buried. */}
                      <div
                        style={{
                          display: 'flex', gap: '14px', flexWrap: 'wrap', marginBottom: '8px',
                          fontSize: '13px',
                        }}
                      >
                        {l.contact_phone && (
                          <a
                            href={`https://wa.me/${String(l.contact_phone).replace(/\D/g, '')}`}
                            target="_blank"
                            rel="noreferrer"
                            style={{
                              display: 'inline-flex', alignItems: 'center', gap: '6px',
                              color: 'var(--accent-primary)', textDecoration: 'none',
                            }}
                          >
                            <Phone size={13} />
                            {l.contact_phone}
                          </a>
                        )}
                        {l.contact_email && (
                          <a
                            href={`mailto:${l.contact_email}`}
                            style={{
                              display: 'inline-flex', alignItems: 'center', gap: '6px',
                              color: 'var(--accent-primary)', textDecoration: 'none',
                            }}
                          >
                            <Mail size={13} />
                            {l.contact_email}
                          </a>
                        )}
                        {!l.contact_phone && !l.contact_email && (
                          <span style={{ color: 'var(--text-muted)', fontSize: '12.5px' }}>
                            No contact details in the post
                          </span>
                        )}
                      </div>

                      <p
                        style={{
                          margin: '0 0 9px', color: 'var(--text-muted)', fontSize: '12.5px',
                          lineHeight: 1.6, display: '-webkit-box', WebkitLineClamp: 2,
                          WebkitBoxOrient: 'vertical', overflow: 'hidden',
                        }}
                      >
                        {l.raw_preview}
                      </p>

                      <div
                        style={{
                          display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap',
                          fontSize: '12px', color: 'var(--text-muted)',
                        }}
                      >
                        <button
                          onClick={() => handleMatch(l)}
                          disabled={matching === l.id || !l.job_id}
                          title={l.job_id ? 'Score this lead against your active resume' : 'This lead has no job record to match'}
                          style={{
                            ...btn(), padding: '5px 11px', fontSize: '12.5px',
                            opacity: matching === l.id || !l.job_id ? 0.55 : 1,
                          }}
                        >
                          {matching === l.id ? (
                            <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} />
                          ) : (
                            <Sparkles size={13} />
                          )}
                          {l.match_score !== null ? 'Re-match' : 'Match'}
                        </button>
                        <span>{l.source_channel_name || l.source_channel}</span>
                        <span style={{ marginLeft: 'auto' }}>
                          {l.received_at ? new Date(l.received_at).toLocaleDateString() : ''}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {stats && (
                <p
                  style={{
                    margin: '14px 0 0', fontSize: '11.5px', color: 'var(--text-muted)',
                    textAlign: 'center', lineHeight: 1.6,
                  }}
                >
                  <Info size={11} style={{ verticalAlign: '-1px', marginRight: '4px' }} />
                  {stats.messages_seen} messages seen · {stats.leads} became leads ·{' '}
                  {stats.promoted} scored as jobs
                  {stats.pending > 0 && ` · ${stats.pending} waiting to be processed`}
                </p>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
};

export default WhatsAppLeads;
