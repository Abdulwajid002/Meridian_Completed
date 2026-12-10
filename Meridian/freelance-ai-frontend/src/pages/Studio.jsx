import React, { useState, useEffect, useCallback, useRef } from 'react';
import AppShell from '../components/AppShell';
import api, { apiErrorMessage } from '../services/api';
import {
  Layers, Sparkles, Loader2, Copy, Check, Save, Download, Trash2, Search,
  AlertCircle, FileText, Mail, FileEdit, Info, Zap, Clock, X, RefreshCw,
} from 'lucide-react';

/**
 * Application Studio (Module 6 — SRS 4.7, 4.8, 4.9).
 *
 * Generate, review, save and track application content.
 *
 * TWO THINGS THIS PAGE IS CAREFUL ABOUT
 *
 * 1. Nothing is saved until the user clicks Save (REQ-7.4). The generated
 *    draft lives in component state and the panel says so plainly, because
 *    "where did my letter go" is the obvious way to lose a user's work.
 *
 * 2. Generated text is never presented as finished. SRS 5.2 requires the user
 *    to review AI output, so placeholders are highlighted, the model that
 *    produced it is named, mock output is badged, and for a tailored resume
 *    every keyword the model introduced is listed for approval (REQ-8.3).
 *
 * The long per-request timeout is deliberate: the axios client defaults to 30
 * seconds, which is fine for ordinary API calls but far too short here. A free
 * model queueing during peak hours can take over a minute, and the gateway may
 * try several models in turn — at 30s the browser would abort a request the
 * server was still working on, and every generation would look like a failure.
 */

const GENERATE_TIMEOUT_MS = 300000;

const CONTENT_TABS = [
  // `hint` is the tooltip. It used to be the requirement ID, which told a
  // user nothing and told an examiner the document had leaked into the UI.
  { id: 'cover_letter', label: 'Cover Letter', icon: Mail, hint: 'A letter addressed to this employer' },
  { id: 'proposal', label: 'Freelance Proposal', icon: FileText, hint: 'A pitch for a freelance brief' },
  { id: 'tailored_resume', label: 'Tailor Resume', icon: FileEdit, hint: 'Your resume, reworded for this role' },
];

const TONES = ['professional', 'friendly', 'confident', 'concise'];

const STATUSES = [
  { id: 'draft', label: 'Draft', colour: 'var(--text-secondary)' },
  { id: 'sent', label: 'Sent', colour: 'var(--accent-primary)' },
  { id: 'interviewing', label: 'Interviewing', colour: 'var(--success)' },
  { id: 'archived', label: 'Archived', colour: 'var(--text-muted)' },
];

const TYPE_LABELS = {
  cover_letter: 'Cover Letter',
  proposal: 'Proposal',
  tailored_resume: 'Tailored Resume',
  application_kit: 'Application Kit',
};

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

/**
 * REQ-7.5 and REQ-8.5: export as a formatted PDF, built in the browser.
 *
 * Done with a print window rather than a PDF library. The project has no PDF
 * dependency on the frontend, and adding one to render plain text would be
 * weight for no gain: every browser's print dialog offers "Save as PDF", and
 * the stylesheet below controls the result's margins and typography. The
 * trade-off, stated honestly: the user picks "Save as PDF" in the dialog
 * rather than getting a file straight away.
 */
function exportAsPdf(title, body) {
  const win = window.open('', '_blank', 'width=820,height=900');
  if (!win) {
    return false;
  }
  const escape = (s) =>
    String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

  // The document contains ONLY the user's own text.
  //
  // Two things used to be printed here and both were wrong on a document the
  // user sends to an employer. A heading built from our own labels put
  // "Tailored Resume — Backend Developer" at the top of a resume, where the
  // first line must be the candidate's name — an ATS reads the opening lines
  // as the candidate's identity. And a "Generated with Meridian" line went
  // into every export, including cover letters: a recruiter should never be
  // told which tool wrote the letter, and an ATS would index it as resume
  // content.
  //
  // `title` is still set, because it never prints — it only supplies the
  // browser's default filename in the Save as PDF dialog.
  //
  // Arial at 11pt, single column, no graphics: the font set every PDF text
  // extractor handles, which is what keeps the export machine-readable.
  win.document.write(`<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${escape(title)}</title>
<style>
  @page { margin: 18mm 16mm; }
  body { font-family: Arial, Helvetica, sans-serif; font-size: 11pt;
         line-height: 1.45; color: #000; max-width: 175mm; margin: 0 auto; }
  pre { white-space: pre-wrap; word-wrap: break-word; font-family: inherit;
        font-size: inherit; margin: 0; }
</style></head>
<body>
  <pre>${escape(body)}</pre>
</body></html>`);
  win.document.close();
  win.focus();
  setTimeout(() => win.print(), 350);
  return true;
}

/** Highlights [PLACEHOLDERS] so the review step is unmissable (SRS 5.2). */
const PlaceholderNotice = ({ text }) => {
  const found = [...new Set((text.match(/\[[A-Z][A-Z0-9 _/-]{1,38}\]/g) || []))];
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
          {found.length} placeholder{found.length === 1 ? '' : 's'} to fill in:
        </strong>{' '}
        {found.join(', ')}
        <div style={{ marginTop: '4px', color: 'var(--text-muted)', fontSize: '12px' }}>
          The AI leaves these blank rather than guessing. Replace them before sending.
        </div>
      </div>
    </div>
  );
};

const Studio = () => {
  // ── Generator state ──────────────────────────────────────────────────
  const [matches, setMatches] = useState([]);
  const [activeResume, setActiveResume] = useState(null);
  const [selectedJob, setSelectedJob] = useState('');
  const [contentType, setContentType] = useState('cover_letter');
  const [tone, setTone] = useState('professional');

  const [generating, setGenerating] = useState(false);
  const [result, setResult] = useState(null);
  const [draftText, setDraftText] = useState('');
  const [dirty, setDirty] = useState(false);

  // ── History state (REQ-9.x) ──────────────────────────────────────────
  const [history, setHistory] = useState([]);
  const [counts, setCounts] = useState({ total: 0 });
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [viewing, setViewing] = useState(null);

  // ── Shared ───────────────────────────────────────────────────────────
  const [llm, setLlm] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [copied, setCopied] = useState(false);
  const [saving, setSaving] = useState(false);
  const elapsedTimer = useRef(null);
  const [elapsed, setElapsed] = useState(0);

  const loadMatches = useCallback(async () => {
    try {
      const { data } = await api.get('/matches', { params: { page_size: 100 } });
      setMatches(data.matches || []);
      setActiveResume(data.active_resume || null);
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not load your matched jobs.'));
    }
  }, []);

  const loadHistory = useCallback(async () => {
    try {
      const { data } = await api.get('/proposals', {
        params: {
          search: search || undefined,
          type: typeFilter || undefined,
          status: statusFilter || undefined,
          page_size: 50,
        },
      });
      setHistory(data.items || []);
      setCounts(data.counts || { total: 0 });
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not load your saved items.'));
    }
  }, [search, typeFilter, statusFilter]);

  const loadLlm = useCallback(async () => {
    try {
      const { data } = await api.get('/proposals/llm-status');
      setLlm(data.llm || null);
    } catch {
      // A status chip must never break the page it sits on.
      setLlm(null);
    }
  }, []);

  useEffect(() => {
    (async () => {
      await Promise.all([loadMatches(), loadHistory(), loadLlm()]);
      setLoading(false);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Debounced re-fetch when a filter changes (REQ-9.4).
  useEffect(() => {
    if (loading) return;
    const t = setTimeout(loadHistory, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search, typeFilter, statusFilter]);

  useEffect(() => () => clearInterval(elapsedTimer.current), []);

  const handleGenerate = async () => {
    if (!selectedJob) {
      setError('Pick a matched job first.');
      return;
    }

    setGenerating(true);
    setError('');
    setNotice('');
    setResult(null);
    setDraftText('');
    setElapsed(0);

    // Generation can run for a minute or more on free models. A visible
    // counter is the difference between "it's working" and "it's broken".
    elapsedTimer.current = setInterval(() => setElapsed((s) => s + 1), 1000);

    try {
      const url =
        contentType === 'tailored_resume' ? '/proposals/tailor-resume' : '/proposals/generate';
      const body =
        contentType === 'tailored_resume'
          ? { job_id: Number(selectedJob) }
          : { job_id: Number(selectedJob), content_type: contentType, tone };

      const { data } = await api.post(url, body, { timeout: GENERATE_TIMEOUT_MS });

      setResult(data);
      setDraftText(data.text || '');
      setDirty(false);
    } catch (err) {
      // REQ-7.6: the API already sends a specific message per failure class
      // (key, credit, rate limit, provider down, no match record), so showing
      // it verbatim is more useful than any generic wording here.
      setError(apiErrorMessage(err, 'Generation failed. Please try again.'));
    } finally {
      clearInterval(elapsedTimer.current);
      setGenerating(false);
      loadLlm();
    }
  };

  const handleSave = async () => {
    if (!result || !draftText.trim()) return;
    setSaving(true);
    setError('');
    try {
      await api.post('/proposals', {
        job_id: Number(selectedJob),
        proposal_type: contentType,
        proposal_text: draftText,
        model_used: result.model_used,
        is_mock: result.is_mock,
      });
      setNotice('Saved as a draft. It is in History below.');
      setDirty(false);
      loadHistory();
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not save.'));
    } finally {
      setSaving(false);
    }
  };

  const handleCopy = async (text) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setError('Your browser blocked clipboard access. Select the text and copy it manually.');
    }
  };

  const handleStatusChange = async (id, status) => {
    try {
      await api.patch(`/proposals/${id}/status`, { status });
      loadHistory();
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not update the status.'));
    }
  };

  const handleDelete = async (id) => {
    if (!window.confirm('Delete this saved item? This cannot be undone.')) return;
    try {
      await api.delete(`/proposals/${id}`);
      if (viewing?.proposal_id === id) setViewing(null);
      loadHistory();
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not delete it.'));
    }
  };

  const handleView = async (id) => {
    try {
      const { data } = await api.get(`/proposals/${id}`);
      setViewing(data.proposal);
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not open that item.'));
    }
  };

  const selectedMatch = matches.find((m) => String(m.job_id) === String(selectedJob));
  const activeTab = CONTENT_TABS.find((t) => t.id === contentType);

  // ── Empty states ────────────────────────────────────────────────────
  const noResume = !loading && !activeResume;
  const noMatches = !loading && activeResume && matches.length === 0;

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
              <Layers size={25} style={{ color: 'var(--accent-primary)' }} />
              Application Studio
            </h1>
            <p style={{ margin: '6px 0 0', color: 'var(--text-secondary)', fontSize: '14px' }}>
              Generate a cover letter, proposal or tailored resume from your resume and a matched job.
            </p>
          </div>

          {/* LLM status: mode and remaining allowance. The free-tier cap is
              account-wide, so knowing what is left avoids running out
              mid-demo. */}
          {llm && (
            <div
              style={{
                ...panel, padding: '12px 14px', minWidth: '210px',
                display: 'flex', flexDirection: 'column', gap: '7px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <Zap size={14} style={{ color: 'var(--accent-primary)' }} />
                <span style={{ fontSize: '12px', fontWeight: 700, color: 'var(--text-muted)' }}>
                  AI MODEL
                </span>
                {llm.configured === false ? (
                  <Badge tone="warn" title="No OpenRouter key is configured">MOCK MODE</Badge>
                ) : (
                  <Badge tone="good">LIVE</Badge>
                )}
              </div>

              {llm.configured === false && (
                <div style={{ fontSize: '11.5px', color: 'var(--text-muted)', lineHeight: 1.5 }}>
                  {llm.error
                    ? llm.error
                    : 'Output will be placeholder text. Set OPENROUTER_API_KEY in freelance-assistant-ai/.env.'}
                </div>
              )}

              {llm.free_model_daily_requests && (
                <div style={{ fontSize: '11.5px', color: 'var(--text-secondary)' }}>
                  Free requests today:{' '}
                  <strong style={{ color: 'var(--text-primary)' }}>
                    {llm.free_model_daily_requests.remaining}
                  </strong>{' '}
                  of {llm.free_model_daily_requests.limit} left
                </div>
              )}

              {Array.isArray(llm.models) && llm.models.length > 0 && (
                <div
                  style={{ fontSize: '11px', color: 'var(--text-muted)', lineHeight: 1.5 }}
                  title={`Fallback order:\n${llm.models.join('\n')}`}
                >
                  {llm.models.length} model{llm.models.length === 1 ? '' : 's'} in fallback chain
                </div>
              )}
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
            <X
              size={16}
              style={{ cursor: 'pointer', color: 'var(--text-muted)', flexShrink: 0 }}
              onClick={() => setError('')}
            />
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
            <X
              size={16}
              style={{ cursor: 'pointer', color: 'var(--text-muted)' }}
              onClick={() => setNotice('')}
            />
          </div>
        )}

        {loading ? (
          <div style={{ ...panel, textAlign: 'center', padding: '56px 20px' }}>
            <Loader2
              size={26}
              style={{ color: 'var(--accent-primary)', animation: 'spin 1s linear infinite' }}
            />
            <p style={{ marginTop: '14px', color: 'var(--text-secondary)' }}>Loading your studio…</p>
          </div>
        ) : (
          <>
            {/* ── Prerequisite empty states ─────────────────────── */}
            {noResume && (
              <div style={{ ...panel, textAlign: 'center', padding: '44px 24px', marginBottom: '20px' }}>
                <FileText size={30} style={{ color: 'var(--text-muted)' }} />
                <h3 style={{ margin: '14px 0 6px', color: 'var(--text-primary)', fontSize: '17px' }}>
                  No active resume yet
                </h3>
                <p style={{ color: 'var(--text-secondary)', fontSize: '14px', margin: 0 }}>
                  Everything here is written from your resume, so upload one first and set it active.
                </p>
                <a href="/resume" style={{ ...btn('primary'), marginTop: '18px', textDecoration: 'none' }}>
                  Go to Resume
                </a>
              </div>
            )}

            {noMatches && (
              <div style={{ ...panel, textAlign: 'center', padding: '44px 24px', marginBottom: '20px' }}>
                <Sparkles size={30} style={{ color: 'var(--text-muted)' }} />
                <h3 style={{ margin: '14px 0 6px', color: 'var(--text-primary)', fontSize: '17px' }}>
                  Run job matching first
                </h3>
                <p
                  style={{
                    color: 'var(--text-secondary)', fontSize: '14px', margin: '0 auto',
                    maxWidth: '460px', lineHeight: 1.6,
                  }}
                >
                  Content can only be generated for a job that has been matched with your resume
                  (BR-3). The match data is what tells the AI which of your skills to lead with and
                  which gaps to avoid overclaiming.
                </p>
                <a href="/jobs" style={{ ...btn('primary'), marginTop: '18px', textDecoration: 'none' }}>
                  Go to Jobs &amp; Matches
                </a>
              </div>
            )}

            {/* ── Generator ─────────────────────────────────────── */}
            {!noResume && !noMatches && (
              <div style={{ ...panel, marginBottom: '20px' }}>
                {/* Type tabs */}
                <div
                  style={{
                    display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '20px',
                    paddingBottom: '18px', borderBottom: '1px solid var(--border-color)',
                  }}
                >
                  {CONTENT_TABS.map((tab) => {
                    const Icon = tab.icon;
                    const on = contentType === tab.id;
                    return (
                      <button
                        key={tab.id}
                        onClick={() => {
                          setContentType(tab.id);
                          setResult(null);
                          setDraftText('');
                          setError('');
                        }}
                        title={tab.hint}
                        style={{
                          ...btn(on ? 'primary' : 'ghost'),
                          borderColor: on ? 'transparent' : 'var(--border-color)',
                        }}
                      >
                        <Icon size={15} />
                        {tab.label}
                      </button>
                    );
                  })}
                </div>

                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: contentType === 'tailored_resume' ? '1fr' : '2fr 1fr',
                    gap: '16px', alignItems: 'end',
                  }}
                >
                  <div>
                    <label style={label} htmlFor="studio-job">
                      Matched job ({matches.length} available)
                    </label>
                    <select
                      id="studio-job"
                      style={input}
                      value={selectedJob}
                      onChange={(e) => {
                        setSelectedJob(e.target.value);
                        setResult(null);
                        setDraftText('');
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

                  {contentType !== 'tailored_resume' && (
                    <div>
                      <label style={label} htmlFor="studio-tone">Tone</label>
                      <select
                        id="studio-tone"
                        style={input}
                        value={tone}
                        onChange={(e) => setTone(e.target.value)}
                      >
                        {TONES.map((t) => (
                          <option key={t} value={t}>
                            {t.charAt(0).toUpperCase() + t.slice(1)}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </div>

                {/* Selected match context — shows the user what the AI will
                    be given, which is also the honest answer to "how does it
                    know?" */}
                {selectedMatch && (
                  <div
                    style={{
                      marginTop: '16px', padding: '13px 15px', background: 'var(--bg-input)',
                      border: '1px solid var(--border-color)', borderRadius: '10px', fontSize: '13px',
                    }}
                  >
                    <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '8px' }}>
                      <Badge tone="info">{Math.round(selectedMatch.match_score)}% match</Badge>
                      {(selectedMatch.matched_skills || []).slice(0, 6).map((s) => (
                        <Badge key={s} tone="good">{s}</Badge>
                      ))}
                    </div>
                    {(selectedMatch.missing_skills || []).length > 0 && (
                      <div style={{ color: 'var(--text-muted)', fontSize: '12px', lineHeight: 1.6 }}>
                        Not in your resume:{' '}
                        {(selectedMatch.missing_skills || []).slice(0, 8).join(', ')} — the AI is
                        told not to claim these.
                      </div>
                    )}
                  </div>
                )}

                <button
                  onClick={handleGenerate}
                  disabled={generating || !selectedJob}
                  style={{
                    ...btn('primary'),
                    marginTop: '18px', width: '100%', padding: '13px',
                    opacity: generating || !selectedJob ? 0.55 : 1,
                    cursor: generating || !selectedJob ? 'not-allowed' : 'pointer',
                  }}
                >
                  {generating ? (
                    <>
                      <Loader2 size={16} style={{ animation: 'spin 1s linear infinite' }} />
                      Generating… {elapsed}s
                    </>
                  ) : (
                    <>
                      <Sparkles size={16} />
                      Generate {activeTab?.label}
                    </>
                  )}
                </button>

                {generating && (
                  <p
                    style={{
                      margin: '10px 0 0', fontSize: '12px', color: 'var(--text-muted)',
                      textAlign: 'center', lineHeight: 1.6,
                    }}
                  >
                    Free models queue during busy hours, and if one is unavailable the next in the
                    chain is tried. This can take up to a minute or two.
                  </p>
                )}
              </div>
            )}

            {/* ── Result ────────────────────────────────────────── */}
            {result && (
              <div style={{ ...panel, marginBottom: '20px' }}>
                <div
                  style={{
                    display: 'flex', alignItems: 'center', gap: '9px', flexWrap: 'wrap',
                    marginBottom: '14px',
                  }}
                >
                  <h3 style={{ margin: 0, fontSize: '16px', fontWeight: 700, color: 'var(--text-primary)' }}>
                    {activeTab?.label}
                  </h3>

                  {/* REQ-7.4 made visible: the draft is not stored yet. */}
                  <Badge tone="warn" title="Nothing is stored until you click Save">
                    NOT SAVED
                  </Badge>

                  {result.is_mock && (
                    <Badge tone="warn" title="No API key configured — this is placeholder text">
                      MOCK OUTPUT
                    </Badge>
                  )}

                  {result.model_used && !result.is_mock && (
                    <Badge tone="neutral" title="The model that produced this text">
                      {result.model_used}
                    </Badge>
                  )}

                  {/* Evidence that REQ-7.3's fallback did something. */}
                  {Array.isArray(result.attempts) && result.attempts.length > 1 && (
                    <Badge
                      tone="info"
                      title={result.attempts
                        .map((a) => `${a.model}: ${a.ok ? 'answered' : a.error || a.status}`)
                        .join('\n')}
                    >
                      <RefreshCw size={10} />
                      fell back after {result.attempts.length - 1}
                    </Badge>
                  )}

                  {dirty && <Badge tone="neutral">edited</Badge>}
                </div>

                {/* Tailored resume: structured view + the keywords the model
                    introduced, which the user must approve (REQ-8.3). */}
                {contentType === 'tailored_resume' && result.structured && (
                  <>
                    {/* An ATS builds its candidate record from the contact
                        block. A resume with no name or email may be filed
                        against nobody, so a missing field is worth saying out
                        loud rather than quietly exporting an unusable file. */}
                    {(result.missing_contact_fields || []).length > 0 && (
                      <div
                        style={{
                          display: 'flex', gap: '10px', padding: '13px 15px', marginBottom: '14px',
                          background: 'var(--warning-bg)', border: '1px solid var(--warning-border)',
                          borderRadius: '10px', fontSize: '13px', color: 'var(--text-secondary)',
                        }}
                      >
                        <AlertCircle
                          size={16}
                          style={{ color: 'var(--warning)', flexShrink: 0, marginTop: '1px' }}
                        />
                        <div>
                          <strong style={{ color: 'var(--warning)' }}>
                            Your profile is missing{' '}
                            {result.missing_contact_fields
                              .map((f) => f.replace(/_/g, ' ').replace('full name', 'name'))
                              .join(', ')}
                            .
                          </strong>
                          <div style={{ marginTop: '4px', color: 'var(--text-muted)', fontSize: '12px', lineHeight: 1.55 }}>
                            Applicant tracking systems read these from the top of the resume to
                            create your candidate record. Add them on your{' '}
                            <a href="/profile" style={{ color: 'var(--accent-primary)' }}>Profile</a>{' '}
                            and regenerate.
                          </div>
                        </div>
                      </div>
                    )}

                    {(result.keywords_added || []).length > 0 && (
                      <div
                        style={{
                          padding: '13px 15px', marginBottom: '14px',
                          background: 'rgba(99,102,241,0.08)',
                          border: '1px solid rgba(99,102,241,0.25)', borderRadius: '10px',
                        }}
                      >
                        <div
                          style={{
                            fontSize: '12px', fontWeight: 700, color: 'var(--accent-primary)',
                            marginBottom: '8px',
                          }}
                        >
                          KEYWORDS ADDED FOR THIS JOB — CHECK EACH ONE
                        </div>
                        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                          {result.keywords_added.map((k) => (
                            <Badge key={k} tone="info">{k}</Badge>
                          ))}
                        </div>
                        <div
                          style={{
                            marginTop: '9px', fontSize: '12px', color: 'var(--text-muted)',
                            lineHeight: 1.55,
                          }}
                        >
                          These are the job's own words applied to experience already in your resume.
                          Remove any you would not defend in an interview. This list is shown here
                          only — it is not written into the resume you export.
                        </div>
                      </div>
                    )}

                    <div
                      style={{
                        padding: '11px 14px', marginBottom: '14px', fontSize: '12.5px',
                        color: 'var(--text-secondary)', background: 'var(--success-bg)',
                        border: '1px solid var(--success-border)', borderRadius: '10px',
                      }}
                    >
                      Your original resume has not been changed — this is a separate
                      tailored copy.
                    </div>
                  </>
                )}

                <textarea
                  value={draftText}
                  onChange={(e) => {
                    setDraftText(e.target.value);
                    setDirty(true);
                  }}
                  spellCheck
                  style={{
                    ...input,
                    minHeight: contentType === 'tailored_resume' ? '460px' : '320px',
                    resize: 'vertical', lineHeight: 1.7, fontSize: '14px',
                    fontFamily: contentType === 'tailored_resume' ? 'ui-monospace, monospace' : 'inherit',
                  }}
                />

                <PlaceholderNotice text={draftText} />

                <div style={{ display: 'flex', gap: '9px', flexWrap: 'wrap', marginTop: '14px' }}>
                  <button onClick={handleSave} disabled={saving || !draftText.trim()} style={btn('primary')}>
                    {saving ? (
                      <Loader2 size={15} style={{ animation: 'spin 1s linear infinite' }} />
                    ) : (
                      <Save size={15} />
                    )}
                    Save as draft
                  </button>
                  <button onClick={() => handleCopy(draftText)} style={btn()}>
                    {copied ? <Check size={15} style={{ color: 'var(--success)' }} /> : <Copy size={15} />}
                    {copied ? 'Copied' : 'Copy'}
                  </button>
                  <button
                    onClick={() => {
                      const title = `${activeTab?.label} — ${selectedMatch?.title || 'Meridian'}`;
                      if (!exportAsPdf(title, draftText)) {
                        setError(
                          'Your browser blocked the print window. Allow pop-ups for this site, then try again.'
                        );
                      }
                    }}
                    style={btn()}
                    title="Opens a print view — choose Save as PDF"
                  >
                    <Download size={15} />
                    Export PDF
                  </button>
                  <button onClick={handleGenerate} disabled={generating} style={btn()}>
                    <RefreshCw size={15} />
                    Regenerate
                  </button>
                </div>
              </div>
            )}

            {/* ── History (REQ-9.x) ─────────────────────────────── */}
            <div style={panel}>
              <div
                style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                  gap: '12px', flexWrap: 'wrap', marginBottom: '16px',
                }}
              >
                <h3
                  style={{
                    display: 'flex', alignItems: 'center', gap: '9px', margin: 0,
                    fontSize: '16px', fontWeight: 700, color: 'var(--text-primary)',
                  }}
                >
                  <Clock size={17} style={{ color: 'var(--accent-primary)' }} />
                  History
                  <span style={{ color: 'var(--text-muted)', fontWeight: 600, fontSize: '14px' }}>
                    ({counts.total || 0})
                  </span>
                </h3>

                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                  {STATUSES.map((s) => (
                    <button
                      key={s.id}
                      onClick={() => setStatusFilter(statusFilter === s.id ? '' : s.id)}
                      style={{
                        ...btn(),
                        padding: '6px 12px', fontSize: '12.5px',
                        borderColor: statusFilter === s.id ? s.colour : 'var(--border-color)',
                        color: statusFilter === s.id ? s.colour : 'var(--text-secondary)',
                      }}
                    >
                      {s.label} {counts[s.id] ? `(${counts[s.id]})` : ''}
                    </button>
                  ))}
                </div>
              </div>

              <div
                style={{
                  display: 'grid', gridTemplateColumns: '1fr 180px', gap: '10px',
                  marginBottom: '16px',
                }}
              >
                <div style={{ position: 'relative' }}>
                  <Search
                    size={15}
                    style={{
                      position: 'absolute', left: '12px', top: '50%',
                      transform: 'translateY(-50%)', color: 'var(--text-muted)',
                    }}
                  />
                  <input
                    style={{ ...input, paddingLeft: '35px' }}
                    placeholder="Search by job title or company…"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                </div>
                <select style={input} value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)}>
                  <option value="">All types</option>
                  {Object.entries(TYPE_LABELS).map(([id, text]) => (
                    <option key={id} value={id}>{text}</option>
                  ))}
                </select>
              </div>

              {history.length === 0 ? (
                <p
                  style={{
                    textAlign: 'center', padding: '34px 18px', color: 'var(--text-muted)',
                    fontSize: '14px', margin: 0,
                  }}
                >
                  {search || typeFilter || statusFilter
                    ? 'Nothing matches those filters.'
                    : 'Nothing saved yet. Generate something above and click Save.'}
                </p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  {history.map((item) => (
                    <div
                      key={item.proposal_id}
                      style={{
                        padding: '14px 16px', background: 'var(--bg-input)',
                        border: '1px solid var(--border-color)', borderRadius: '12px',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex', alignItems: 'center', gap: '9px',
                          flexWrap: 'wrap', marginBottom: '7px',
                        }}
                      >
                        <strong style={{ color: 'var(--text-primary)', fontSize: '14px' }}>
                          {item.job_title || 'Job no longer listed'}
                        </strong>
                        {item.job_company && (
                          <span style={{ color: 'var(--text-secondary)', fontSize: '13px' }}>
                            · {item.job_company}
                          </span>
                        )}
                        <Badge tone="neutral">{TYPE_LABELS[item.proposal_type] || item.proposal_type}</Badge>
                        {item.is_mock && <Badge tone="warn">MOCK</Badge>}
                      </div>

                      <p
                        style={{
                          margin: '0 0 10px', color: 'var(--text-secondary)', fontSize: '13px',
                          lineHeight: 1.6, display: '-webkit-box', WebkitLineClamp: 2,
                          WebkitBoxOrient: 'vertical', overflow: 'hidden',
                        }}
                      >
                        {item.preview}
                      </p>

                      <div
                        style={{
                          display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap',
                          fontSize: '12px', color: 'var(--text-muted)',
                        }}
                      >
                        <select
                          value={item.status}
                          onChange={(e) => handleStatusChange(item.proposal_id, e.target.value)}
                          style={{ ...input, width: 'auto', padding: '5px 9px', fontSize: '12.5px' }}
                          title="Draft, sent, interviewing or archived"
                        >
                          {STATUSES.map((s) => (
                            <option key={s.id} value={s.id}>{s.label}</option>
                          ))}
                        </select>

                        <button
                          onClick={() => handleView(item.proposal_id)}
                          style={{ ...btn(), padding: '5px 11px', fontSize: '12.5px' }}
                        >
                          Open
                        </button>
                        <button
                          onClick={() => handleDelete(item.proposal_id)}
                          style={{
                            ...btn(), padding: '5px 11px', fontSize: '12.5px',
                            color: 'var(--danger)', borderColor: 'var(--danger-border)',
                          }}
                        >
                          <Trash2 size={13} />
                          Delete
                        </button>

                        <span style={{ marginLeft: 'auto' }}>
                          {item.model_used ? `${item.model_used} · ` : ''}
                          {new Date(item.updated_at).toLocaleDateString()}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}

        {/* ── Saved-item viewer ─────────────────────────────────── */}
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
              onClick={(e) => e.stopPropagation()}
              style={{
                ...panel, maxWidth: '760px', width: '100%', maxHeight: '86vh',
                overflowY: 'auto', background: 'var(--bg-elevated)',
              }}
            >
              <div
                style={{
                  display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between',
                  gap: '12px', marginBottom: '14px',
                }}
              >
                <div>
                  <h3 style={{ margin: 0, fontSize: '17px', color: 'var(--text-primary)' }}>
                    {viewing.job_title || 'Job no longer listed'}
                  </h3>
                  <div
                    style={{
                      display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '8px',
                    }}
                  >
                    <Badge tone="neutral">
                      {TYPE_LABELS[viewing.proposal_type] || viewing.proposal_type}
                    </Badge>
                    <Badge tone="neutral">{viewing.status}</Badge>
                    {viewing.is_mock && <Badge tone="warn">MOCK</Badge>}
                    {viewing.model_used && <Badge tone="neutral">{viewing.model_used}</Badge>}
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
                {viewing.proposal_text}
              </pre>

              <div style={{ display: 'flex', gap: '9px', flexWrap: 'wrap', marginTop: '14px' }}>
                <button onClick={() => handleCopy(viewing.proposal_text)} style={btn()}>
                  {copied ? <Check size={15} style={{ color: 'var(--success)' }} /> : <Copy size={15} />}
                  {copied ? 'Copied' : 'Copy'}
                </button>
                <button
                  onClick={() =>
                    exportAsPdf(
                      `${TYPE_LABELS[viewing.proposal_type]} — ${viewing.job_title || 'Meridian'}`,
                      viewing.proposal_text
                    )
                  }
                  style={btn()}
                >
                  <Download size={15} />
                  Export PDF
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </AppShell>
  );
};

export default Studio;
