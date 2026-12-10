import React, { useEffect, useState, useCallback, useRef } from 'react';
import { useLocation } from 'react-router-dom';
import AppShell from '../components/AppShell';
import api, { apiErrorMessage } from '../services/api';
import {
  Sparkles,
  ShieldAlert,
  ScanLine,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  ExternalLink,
  Lock,
  Monitor,
  Clock,
  RotateCcw,
} from 'lucide-react';

/**
 * Auto-Apply — SRS 4.13 (REQ-13.1 … REQ-13.7).
 *
 * ── WHY THERE IS A CONFIRMATION STEP ────────────────────────────────────
 *
 * SRS 4.13.2 step 4 is "The user confirms the fill". The scan result is not
 * a progress screen to click through; it is the last moment before text is
 * typed into a stranger's form in the user's name. Every mapped value is
 * shown, every skip carries its reason, and every value is editable.
 *
 * ── WHY SKIPS ARE SHOWN AS PROMINENTLY AS FILLS ─────────────────────────
 *
 * A required field that Meridian skipped is the thing most likely to make
 * the user's application fail — they submit, the site rejects it, and the
 * reason is a blank box they never saw. Required skips are therefore
 * counted in the summary and flagged in red in the list.
 */

const CONF_STYLE = {
  high: { bg: 'var(--success-bg)', fg: 'var(--success)', label: 'High' },
  medium: { bg: 'var(--warning-bg)', fg: 'var(--warning)', label: 'Medium' },
  low: { bg: 'var(--bg-elevated)', fg: 'var(--text-secondary)', label: 'Low' },
  skip: { bg: 'var(--bg-elevated)', fg: 'var(--text-muted)', label: 'Skipped' },
};

const AutoApply = () => {
  // The Jobs page passes a job through router state when its Auto-Apply
  // button is used, so the user does not have to find the same job again in
  // this page's dropdown.
  const location = useLocation();
  const [matches, setMatches] = useState([]);
  const [jobId, setJobId] = useState(
    location.state?.jobId ? String(location.state.jobId) : ''
  );
  const [documents, setDocuments] = useState([]);
  const [proposalId, setProposalId] = useState('');

  const [scanning, setScanning] = useState(false);
  const [scan, setScan] = useState(null);
  const [overrides, setOverrides] = useState({});

  const [filling, setFilling] = useState(false);
  const [result, setResult] = useState(null);
  const [session, setSession] = useState({ open: false });

  const [error, setError] = useState('');
  const [blocked, setBlocked] = useState([]);
  const pollRef = useRef(null);

  const selected = matches.find((m) => String(m.job_id) === String(jobId));

  // ── Loading ──────────────────────────────────────────────────────────
  const loadMatches = useCallback(async () => {
    try {
      const { data } = await api.get('/matches', { params: { page_size: 100 } });
      setMatches(data.matches || []);
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not load your matched jobs.'));
    }
  }, []);

  const loadBlocked = useCallback(async () => {
    try {
      const { data } = await api.get('/auto-apply/blocked-domains');
      setBlocked(data.domains || []);
    } catch {
      setBlocked([]);
    }
  }, []);

  const loadDocuments = useCallback(async (id) => {
    if (!id) {
      setDocuments([]);
      return;
    }
    try {
      const { data } = await api.get('/proposals', { params: { page_size: 50 } });
      setDocuments((data.items || []).filter((p) => String(p.job_id) === String(id)));
    } catch {
      setDocuments([]);
    }
  }, []);

  const pollStatus = useCallback(async () => {
    try {
      const { data } = await api.get('/auto-apply/status');
      setSession(data);
      return data;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    loadMatches();
    loadBlocked();
    pollStatus();
  }, [loadMatches, loadBlocked, pollStatus]);

  useEffect(() => {
    loadDocuments(jobId);
    setProposalId('');
  }, [jobId, loadDocuments]);

  // REQ-13.6 — the countdown on the open window has to keep moving, or the
  // user cannot tell whether they still have time to finish the form.
  useEffect(() => {
    if (!session.open) {
      if (pollRef.current) clearInterval(pollRef.current);
      return undefined;
    }
    pollRef.current = setInterval(pollStatus, 5000);
    return () => clearInterval(pollRef.current);
  }, [session.open, pollStatus]);

  // ── Actions ──────────────────────────────────────────────────────────
  const doScan = async () => {
    if (!jobId) return;
    setScanning(true);
    setError('');
    setScan(null);
    setResult(null);
    setOverrides({});
    try {
      const { data } = await api.post(
        '/auto-apply/scan',
        { jobId: Number(jobId), proposalId: proposalId ? Number(proposalId) : undefined },
        { timeout: 90000 }
      );
      setScan(data);
    } catch (err) {
      setError(apiErrorMessage(err, 'The form could not be scanned.'));
    } finally {
      setScanning(false);
    }
  };

  const doFill = async () => {
    if (!scan) return;
    setFilling(true);
    setError('');
    try {
      const { data } = await api.post(
        '/auto-apply/fill',
        { scanId: scan.scan_id, overrides },
        { timeout: 180000 }
      );
      setResult(data);
      await pollStatus();
    } catch (err) {
      setError(apiErrorMessage(err, 'The form could not be filled.'));
    } finally {
      setFilling(false);
    }
  };

  const closeWindow = async () => {
    try {
      await api.delete('/auto-apply/session');
      setSession({ open: false });
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not close the window.'));
    }
  };

  const summary = scan?.summary;

  // A field the user can never see on the page cannot be checked by them.
  const isTechnical = (f) => f.type === 'hidden' || f.rule === 'security_token';
  const visibleFields = (scan?.fields || []).filter((f) => !isTechnical(f));
  const technicalFields = (scan?.fields || []).filter(isTechnical);

  return (
    <AppShell
      title="Auto-Apply"
      subtitle="Meridian opens the application form, fills what it knows, and hands it to you. It never submits."
    >
      {/* ── The promise, stated before anything happens ─────────── */}
      <div
        className="glass-panel"
        style={{
          padding: '15px 18px',
          marginBottom: '20px',
          borderColor: 'var(--success-border)',
          backgroundColor: 'var(--success-bg)',
          display: 'flex',
          gap: '12px',
          alignItems: 'flex-start',
        }}
      >
        <Lock size={17} style={{ color: 'var(--success)', flexShrink: 0, marginTop: '2px' }} />
        <div style={{ fontSize: '12.5px', color: 'var(--text-secondary)', lineHeight: 1.6 }}>
          <strong style={{ color: 'var(--text-primary)' }}>Meridian never submits.</strong>{' '}
          It fills the fields it is confident about, outlines them in green, and leaves the browser
          window open for you to check everything and press Submit yourself. File uploads, CAPTCHAs,
          security tokens and anything about pay are always left for you.
          {blocked.length > 0 && (
            <>
              {' '}
              It refuses to touch{' '}
              <span style={{ color: 'var(--warning)' }}>{blocked.slice(0, 4).join(', ')}</span> and{' '}
              {blocked.length - 4} other sites that ban automation.
            </>
          )}
        </div>
      </div>

      {error && (
        <div
          className="glass-panel"
          style={{
            padding: '15px 18px',
            marginBottom: '20px',
            borderColor: 'var(--danger-border)',
            backgroundColor: 'var(--danger-bg)',
            display: 'flex',
            gap: '12px',
            alignItems: 'flex-start',
          }}
        >
          <ShieldAlert size={17} style={{ color: 'var(--danger)', flexShrink: 0, marginTop: '1px' }} />
          <div style={{ fontSize: '13px', color: 'var(--text-primary)', lineHeight: 1.55 }}>{error}</div>
        </div>
      )}

      {/* ── An open window takes over the page (REQ-13.6) ───────── */}
      {session.open && (
        <div
          className="glass-panel"
          style={{
            padding: '18px 20px',
            marginBottom: '20px',
            borderColor: 'var(--accent-primary)',
            display: 'flex',
            gap: '14px',
            alignItems: 'center',
            flexWrap: 'wrap',
          }}
        >
          <Monitor size={20} style={{ color: 'var(--accent-primary)', flexShrink: 0 }} />
          <div style={{ flex: 1, minWidth: '240px' }}>
            <div style={{ fontSize: '14px', fontWeight: 800, color: 'var(--text-primary)' }}>
              A form is open on {session.host}
            </div>
            <div style={{ fontSize: '12.5px', color: 'var(--text-secondary)', marginTop: '3px' }}>
              {session.filled} field{session.filled === 1 ? '' : 's'} filled. Switch to that browser
              window, check every value, and submit it yourself.
            </div>
          </div>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '7px',
              fontSize: '12.5px',
              color: 'var(--warning)',
              fontWeight: 700,
            }}
          >
            <Clock size={14} />
            closes in {Math.floor((session.closes_in_seconds || 0) / 60)}m{' '}
            {(session.closes_in_seconds || 0) % 60}s
          </div>
          <button onClick={closeWindow} className="btn-secondary" style={{ padding: '8px 14px' }}>
            <XCircle size={14} />
            <span>Close it now</span>
          </button>
        </div>
      )}

      {/* ── Step 1: choose the job ──────────────────────────────── */}
      <div className="glass-panel" style={{ padding: '22px', marginBottom: '20px' }}>
        <h2
          style={{
            fontSize: '14.5px',
            fontWeight: 800,
            color: 'var(--text-primary)',
            marginBottom: '16px',
            display: 'flex',
            alignItems: 'center',
            gap: '9px',
          }}
        >
          <Sparkles size={16} style={{ color: 'var(--accent-primary)' }} />
          1. Choose a matched job
        </h2>

        {matches.length === 0 ? (
          <p style={{ fontSize: '13px', color: 'var(--text-secondary)', lineHeight: 1.6 }}>
            No matched jobs yet. Upload a resume, sync jobs, and run matching on the Jobs page
            first — Auto-Apply needs a processed active resume (SRS 4.13.2 pre-condition).
          </p>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            <div>
              <label
                style={{
                  display: 'block',
                  fontSize: '11.5px',
                  fontWeight: 700,
                  color: 'var(--text-muted)',
                  marginBottom: '7px',
                  letterSpacing: '0.4px',
                }}
              >
                JOB
              </label>
              <select
                value={jobId}
                onChange={(e) => setJobId(e.target.value)}
                style={inputStyle}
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

            {selected && (
              <div
                style={{
                  padding: '12px 14px',
                  borderRadius: '10px',
                  backgroundColor: 'var(--bg-input)',
                  border: '1px solid var(--border-color)',
                  fontSize: '12px',
                  color: 'var(--text-secondary)',
                  wordBreak: 'break-all',
                }}
              >
                <ExternalLink size={12} style={{ display: 'inline', marginRight: '6px' }} />
                {selected.job_url}
              </div>
            )}

            <div>
              <label
                style={{
                  display: 'block',
                  fontSize: '11.5px',
                  fontWeight: 700,
                  color: 'var(--text-muted)',
                  marginBottom: '7px',
                  letterSpacing: '0.4px',
                }}
              >
                COVER LETTER TO USE (OPTIONAL)
              </label>
              <select
                value={proposalId}
                onChange={(e) => setProposalId(e.target.value)}
                style={inputStyle}
                disabled={!jobId}
              >
                <option value="">
                  {documents.length === 0
                    ? 'No saved documents for this job'
                    : 'Most recent cover letter or proposal'}
                </option>
                {documents.map((d) => (
                  <option key={d.proposal_id} value={d.proposal_id}>
                    {d.proposal_type.replace(/_/g, ' ')} — saved{' '}
                    {new Date(d.created_at).toLocaleDateString()}
                  </option>
                ))}
              </select>
              <p style={{ fontSize: '11px', color: 'var(--text-muted)', marginTop: '6px', lineHeight: 1.5 }}>
                Auto-Apply never generates text. It only uses a document you already wrote and saved
                in Application Studio, so nothing an employer reads is text you have not seen.
              </p>
            </div>

            <button
              onClick={doScan}
              className="btn-primary"
              disabled={!jobId || scanning || session.open}
              style={{ alignSelf: 'flex-start' }}
            >
              <ScanLine size={15} />
              <span>{scanning ? 'Scanning the form…' : 'Scan the application form'}</span>
            </button>
            {session.open && (
              <p style={{ fontSize: '11.5px', color: 'var(--warning)' }}>
                Close the open form window before scanning another job.
              </p>
            )}
          </div>
        )}
      </div>

      {/* ── Step 2: confirm (SRS 4.13.2 step 4) ─────────────────── */}
      {scan && (
        <div className="glass-panel" style={{ padding: '22px', marginBottom: '20px' }}>
          <h2
            style={{
              fontSize: '14.5px',
              fontWeight: 800,
              color: 'var(--text-primary)',
              marginBottom: '6px',
              display: 'flex',
              alignItems: 'center',
              gap: '9px',
            }}
          >
            <CheckCircle2 size={16} style={{ color: 'var(--accent-primary)' }} />
            2. Check what will be typed
          </h2>
          <p style={{ fontSize: '12.5px', color: 'var(--text-secondary)', marginBottom: '16px' }}>
            {scan.summary.total} field{scan.summary.total === 1 ? '' : 's'} found on {scan.host}.
            Edit any value before filling — what you type wins over what Meridian guessed.
          </p>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginBottom: '18px' }}>
            <span className="pill-badge pill-success">
              {summary.fill + summary.select} will be filled
            </span>
            <span className="pill-badge" style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-secondary)' }}>
              {summary.skip} left for you
            </span>
            {summary.required_skipped > 0 && (
              <span className="pill-badge pill-danger">
                {summary.required_skipped} required field
                {summary.required_skipped === 1 ? '' : 's'} you must complete
              </span>
            )}
          </div>

          {/* Hidden and security-token fields are split out below.
              They are still reported — REQ-13.1 says "all detected fields" —
              but they were occupying the top of the list, which is where the
              user needs to see the fields they must actually complete. A
              field with no on-screen presence is not something anyone can
              check, so it belongs out of the way rather than first. */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '9px' }}>
            {visibleFields.map((f) => {
              const conf = CONF_STYLE[f.confidence] || CONF_STYLE.low;
              const value = overrides[String(f.index)] ?? f.value;
              const requiredSkip = f.action === 'skip' && f.required;
              return (
                <div
                  key={f.index}
                  style={{
                    padding: '13px 15px',
                    borderRadius: '11px',
                    backgroundColor: 'var(--bg-input)',
                    border: `1px solid ${requiredSkip ? 'var(--danger-border)' : 'var(--border-color)'}`,
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '10px',
                      marginBottom: '8px',
                      flexWrap: 'wrap',
                    }}
                  >
                    <span style={{ fontSize: '13px', fontWeight: 700, color: 'var(--text-primary)' }}>
                      {f.label}
                    </span>
                    {f.required && (
                      <span
                        className="pill-badge"
                        style={{ backgroundColor: 'var(--danger-bg)', color: 'var(--danger)' }}
                      >
                        required
                      </span>
                    )}
                    <span
                      className="pill-badge"
                      style={{ backgroundColor: conf.bg, color: conf.fg }}
                    >
                      {conf.label}
                    </span>
                    <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                      {f.tag}
                      {f.type && f.type !== f.tag ? `/${f.type}` : ''}
                    </span>
                  </div>

                  <input
                    type="text"
                    value={value}
                    placeholder={
                      f.action === 'skip' ? 'Left blank — type a value to fill it anyway' : ''
                    }
                    onChange={(e) =>
                      setOverrides((prev) => ({ ...prev, [String(f.index)]: e.target.value }))
                    }
                    disabled={['file', 'password', 'captcha', 'security_token'].includes(f.rule)}
                    style={{ ...inputStyle, fontSize: '12.5px', padding: '9px 11px' }}
                  />

                  <p
                    style={{
                      fontSize: '11.5px',
                      color: requiredSkip ? 'var(--danger)' : 'var(--text-muted)',
                      marginTop: '7px',
                      lineHeight: 1.5,
                    }}
                  >
                    {f.reason}
                  </p>
                </div>
              );
            })}
          </div>

          {technicalFields.length > 0 && (
            <details style={{ marginTop: '14px' }}>
              <summary
                style={{
                  cursor: 'pointer',
                  fontSize: '12px',
                  color: 'var(--text-muted)',
                  padding: '9px 0',
                }}
              >
                {technicalFields.length} hidden field
                {technicalFields.length === 1 ? '' : 's'} the site sets itself — never touched
              </summary>
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '7px',
                  marginTop: '8px',
                }}
              >
                {technicalFields.map((f) => (
                  <div
                    key={f.index}
                    style={{
                      padding: '10px 13px',
                      borderRadius: '9px',
                      backgroundColor: 'var(--bg-input)',
                      border: '1px solid var(--border-color)',
                      fontSize: '12px',
                      color: 'var(--text-muted)',
                    }}
                  >
                    <strong style={{ color: 'var(--text-secondary)' }}>{f.label}</strong> — {f.reason}
                  </div>
                ))}
              </div>
            </details>
          )}

          <button
            onClick={doFill}
            className="btn-primary"
            disabled={filling || session.open}
            style={{ marginTop: '20px' }}
          >
            <Sparkles size={15} />
            <span>{filling ? 'Opening the browser and typing…' : 'Fill the form — do not submit'}</span>
          </button>
        </div>
      )}

      {/* ── Step 3: what happened ──────────────────────────────── */}
      {result && (
        <div
          className="glass-panel"
          style={{
            padding: '22px',
            borderColor: result.timed_out ? 'var(--warning-border)' : 'var(--success-border)',
          }}
        >
          <h2
            style={{
              fontSize: '14.5px',
              fontWeight: 800,
              color: 'var(--text-primary)',
              marginBottom: '12px',
              display: 'flex',
              alignItems: 'center',
              gap: '9px',
            }}
          >
            {result.timed_out ? (
              <AlertTriangle size={16} style={{ color: 'var(--warning)' }} />
            ) : (
              <CheckCircle2 size={16} style={{ color: 'var(--success)' }} />
            )}
            3. Done — the form is waiting for you
          </h2>

          <p style={{ fontSize: '13px', color: 'var(--text-secondary)', lineHeight: 1.6 }}>
            {result.message}
          </p>

          {result.blocked_submissions > 0 && (
            <p
              style={{
                fontSize: '12px',
                color: 'var(--warning)',
                marginTop: '10px',
                lineHeight: 1.55,
              }}
            >
              The page tried to submit itself {result.blocked_submissions} time
              {result.blocked_submissions === 1 ? '' : 's'} while being filled. Meridian stopped it.
              Your own click on Submit still works normally.
            </p>
          )}

          {result.failed?.length > 0 && (
            <div style={{ marginTop: '14px' }}>
              <div style={{ fontSize: '12px', fontWeight: 700, color: 'var(--warning)', marginBottom: '7px' }}>
                {result.failed.length} field{result.failed.length === 1 ? '' : 's'} could not be
                filled — complete these by hand:
              </div>
              <ul style={{ paddingLeft: '18px', fontSize: '12px', color: 'var(--text-secondary)' }}>
                {result.failed.map((f) => (
                  <li key={f.index} style={{ marginBottom: '4px' }}>
                    {f.label} — {f.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <button
            onClick={() => {
              setScan(null);
              setResult(null);
              setOverrides({});
            }}
            className="btn-secondary"
            style={{ marginTop: '18px' }}
          >
            <RotateCcw size={14} />
            <span>Start another one</span>
          </button>
        </div>
      )}
    </AppShell>
  );
};

const inputStyle = {
  width: '100%',
  padding: '11px 13px',
  borderRadius: '10px',
  border: '1px solid var(--border-color)',
  backgroundColor: 'var(--bg-input)',
  color: 'var(--text-primary)',
  fontSize: '13px',
  fontFamily: 'inherit',
  outline: 'none',
};

export default AutoApply;
