import React, { useState, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import AppShell from '../components/AppShell';
import WhatsAppLeads from '../components/WhatsAppLeads';
import api, { apiErrorMessage } from '../services/api';
import {
  RefreshCw, Search, MapPin, Briefcase, Target, AlertCircle, X,
  ExternalLink, Loader2, Building2, Info, ChevronLeft, ChevronRight, Sparkles,
} from 'lucide-react';

/**
 * Jobs & Matches (Module 4 + 5 — SRS 4.5 and 4.6).
 *
 * One page rather than two, because a job and its match score are the same
 * thing to the user: "should I apply to this?" Splitting them would mean
 * clicking back and forth to answer one question.
 */

const scoreColour = (s) => {
  if (s === null || s === undefined) return 'var(--text-muted)';
  if (s >= 70) return 'var(--success)';
  if (s >= 40) return 'var(--warning)';
  return 'var(--text-secondary)';
};

/** Match score as a ring, so it reads at a glance in a list. */
const ScoreRing = ({ score, size = 54 }) => {
  const r = (size - 8) / 2;
  const circ = 2 * Math.PI * r;
  const pct = score === null || score === undefined ? 0 : Math.max(0, Math.min(100, score));
  const colour = scoreColour(score);

  return (
    <div style={{ position: 'relative', width: size, height: size, flexShrink: 0 }}>
      <svg width={size} height={size} style={{ transform: 'rotate(-90deg)' }}>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none"
          stroke="var(--border-color)" strokeWidth="4" />
        <circle cx={size / 2} cy={size / 2} r={r} fill="none"
          stroke={colour} strokeWidth="4" strokeLinecap="round"
          strokeDasharray={circ} strokeDashoffset={circ - (pct / 100) * circ}
          style={{ transition: 'stroke-dashoffset 0.5s ease' }} />
      </svg>
      <div style={{
        position: 'absolute', inset: 0, display: 'flex', alignItems: 'center',
        justifyContent: 'center', fontSize: size > 50 ? '13px' : '11px',
        fontWeight: 800, color: colour,
      }}>
        {score === null || score === undefined ? '—' : `${Math.round(score)}%`}
      </div>
    </div>
  );
};

const Jobs = () => {
  const [jobs, setJobs] = useState([]);
  const [pagination, setPagination] = useState({ page: 1, total: 0, total_pages: 1 });
  const [activeResume, setActiveResume] = useState(null);
  const [gaps, setGaps] = useState([]);

  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [matching, setMatching] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [selected, setSelected] = useState(null);

  const [filters, setFilters] = useState({
    search: '', location: '', remote_only: false, sort: 'score', days: 'all', min_score: '',
  });
  const [page, setPage] = useState(1);

  const fetchJobs = useCallback(async (p = page) => {
    try {
      const params = new URLSearchParams({ page: String(p), page_size: '10', sort: filters.sort, days: filters.days });
      if (filters.search) params.set('search', filters.search);
      if (filters.location) params.set('location', filters.location);
      if (filters.remote_only) params.set('remote_only', 'true');
      if (filters.min_score) params.set('min_score', filters.min_score);

      const res = await api.get(`/jobs?${params.toString()}`);
      if (res.data?.success) {
        setJobs(res.data.jobs || []);
        setPagination(res.data.pagination);
        setActiveResume(res.data.active_resume);
      }
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not load jobs.'));
    }
  }, [filters, page]);

  const fetchGaps = useCallback(async () => {
    try {
      const res = await api.get('/matches/gaps?limit=6');
      if (res.data?.success) setGaps(res.data.gaps || []);
    } catch {
      // No active resume or no matches yet — the panel simply stays hidden.
    }
  }, []);

  useEffect(() => {
    (async () => {
      await Promise.all([fetchJobs(1), fetchGaps()]);
      setLoading(false);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSync = async () => {
    setSyncing(true); setError(''); setNotice('');
    try {
      const res = await api.post('/jobs/sync', {
        keyword: filters.search || undefined,
        location: filters.location || undefined,
        remote_only: filters.remote_only,
      });
      if (res.data?.success) {
        // Mock mode is stated outright. A demo that silently shows fixtures as
        // live results is the kind of thing that unravels in a viva.
        const modeNote = res.data.mode === 'mock'
          ? ' (sample data — add RAPIDAPI_KEY to Backend/.env for live listings)'
          : '';
        setNotice(res.data.message + modeNote);
        setPage(1);
        await fetchJobs(1);
      }
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not fetch jobs.'));
    } finally {
      setSyncing(false);
    }
  };

  const handleMatch = async () => {
    setMatching(true); setError(''); setNotice('');
    try {
      const res = await api.post('/matches/run', { only_unmatched: false });
      if (res.data?.success) {
        setNotice(
          `Scored ${res.data.matched} job${res.data.matched === 1 ? '' : 's'} against ` +
          `"${res.data.active_resume.original_name}". Average ${res.data.average_score}%, ` +
          `${res.data.top_matches} above 60%.`
        );
        setFilters((f) => ({ ...f, sort: 'score' }));
        await Promise.all([fetchJobs(page), fetchGaps()]);
      }
    } catch (err) {
      setError(apiErrorMessage(err, 'Matching failed.'));
    } finally {
      setMatching(false);
    }
  };

  const applyFilters = async (e) => {
    e?.preventDefault();
    setPage(1);
    await fetchJobs(1);
  };

  const goToPage = async (p) => {
    setPage(p);
    await fetchJobs(p);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const openJob = async (jobId) => {
    try {
      const res = await api.get(`/jobs/${jobId}`);
      if (res.data?.success) setSelected(res.data.job);
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not open that job.'));
    }
  };

  const inputStyle = {
    padding: '10px 13px', borderRadius: '9px', fontSize: '13px', fontFamily: 'inherit',
    border: '1px solid var(--border-color)', backgroundColor: 'var(--bg-input)',
    color: 'var(--text-primary)', outline: 'none',
  };

  return (
    <AppShell
      title="Jobs & Matches"
      subtitle={activeResume
        ? `Scored against ${activeResume.original_name}`
        : 'Upload and activate a resume to see match scores'}
      actions={
        <>
          {/* Searching needs either an active resume (to build the query from
              its skills) or a keyword the user typed. Disabling the button is
              kinder than letting them click it and get a 400 back. */}
          <button
            className="btn-secondary"
            onClick={handleSync}
            disabled={syncing || (!activeResume && !filters.search)}
            title={
              !activeResume && !filters.search
                ? 'Activate a resume, or type a keyword below, to search for jobs'
                : 'Search for jobs'
            }
          >
            {syncing ? <Loader2 size={15} className="spin" /> : <RefreshCw size={15} />}
            <span>{syncing ? 'Fetching…' : 'Fetch jobs'}</span>
          </button>
          <button className="btn-primary" onClick={handleMatch} disabled={matching || !activeResume}>
            {matching ? <Loader2 size={16} className="spin" /> : <Target size={16} />}
            <span>{matching ? 'Scoring…' : 'Match my resume'}</span>
          </button>
        </>
      }
    >
      {error && (
        <div className="glass-panel" style={{ padding: '14px 18px', marginBottom: '18px',
          borderColor: 'var(--danger-border)', backgroundColor: 'var(--danger-bg)',
          display: 'flex', alignItems: 'center', gap: '10px' }}>
          <AlertCircle size={17} style={{ color: 'var(--danger)', flexShrink: 0 }} />
          <span style={{ fontSize: '13.5px', flex: 1 }}>{error}</span>
          <button onClick={() => setError('')} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)' }}><X size={15} /></button>
        </div>
      )}

      {notice && (
        <div className="glass-panel" style={{ padding: '14px 18px', marginBottom: '18px',
          borderColor: 'var(--border-focus)', display: 'flex', alignItems: 'center', gap: '10px' }}>
          <Info size={17} style={{ color: 'var(--accent-primary)', flexShrink: 0 }} />
          <span style={{ fontSize: '13.5px', flex: 1 }}>{notice}</span>
          <button onClick={() => setNotice('')} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)' }}><X size={15} /></button>
        </div>
      )}

      {/* ── WhatsApp job leads (Module 8 — SRS 4.12) ─────────── */}
      {/* SRS 4.12.2 step 1 puts this on the Jobs page: "The user opens the
          WhatsApp section on the Jobs page and clicks Connect". Collapsed by
          default so it does not push the formal job list down the page. */}
      <WhatsAppLeads />

      {/* ── Skill gaps (REQ-6.4) ─────────────────────────────── */}
      {gaps.length > 0 && (
        <div className="glass-panel" style={{ padding: '18px 22px', marginBottom: '18px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '12px' }}>
            <Sparkles size={15} style={{ color: 'var(--accent-secondary)' }} />
            <span style={{ fontSize: '13px', fontWeight: 800 }}>Skills that would raise your scores</span>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
            {gaps.map((g) => (
              <span key={g.skill} className="pill-badge" style={{
                backgroundColor: 'var(--warning-bg)', border: '1px solid var(--warning-border)',
                color: 'var(--text-primary)' }}>
                {g.skill}
                <span style={{ color: 'var(--text-muted)', marginLeft: '5px', fontWeight: 600 }}>
                  {g.job_count} job{g.job_count === 1 ? '' : 's'}
                </span>
              </span>
            ))}
          </div>
        </div>
      )}

      {/* ── Filters ──────────────────────────────────────────── */}
      <form onSubmit={applyFilters} className="glass-panel"
        style={{ padding: '16px 18px', marginBottom: '18px', display: 'flex',
          gap: '10px', flexWrap: 'wrap', alignItems: 'center' }}>
        <div style={{ position: 'relative', flex: '1 1 220px', minWidth: 0 }}>
          <Search size={15} style={{ position: 'absolute', left: '11px', top: '50%',
            transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
          <input type="text" placeholder="Title, company or keyword"
            value={filters.search}
            onChange={(e) => setFilters({ ...filters, search: e.target.value })}
            style={{ ...inputStyle, width: '100%', paddingLeft: '34px' }} />
        </div>

        <div style={{ position: 'relative', flex: '0 1 170px' }}>
          <MapPin size={15} style={{ position: 'absolute', left: '11px', top: '50%',
            transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
          <input type="text" placeholder="Location"
            value={filters.location}
            onChange={(e) => setFilters({ ...filters, location: e.target.value })}
            style={{ ...inputStyle, width: '100%', paddingLeft: '34px' }} />
        </div>

        <select value={filters.sort} onChange={(e) => setFilters({ ...filters, sort: e.target.value })} style={inputStyle}>
          <option value="score">Best match first</option>
          <option value="recent">Newest first</option>
        </select>

        <select value={filters.min_score} onChange={(e) => setFilters({ ...filters, min_score: e.target.value })} style={inputStyle}>
          <option value="">Any score</option>
          <option value="40">40%+</option>
          <option value="60">60%+</option>
          <option value="80">80%+</option>
        </select>

        <label style={{ display: 'flex', alignItems: 'center', gap: '7px', fontSize: '13px',
          color: 'var(--text-secondary)', cursor: 'pointer' }}>
          <input type="checkbox" checked={filters.remote_only}
            onChange={(e) => setFilters({ ...filters, remote_only: e.target.checked })}
            style={{ accentColor: 'var(--accent-primary)' }} />
          Remote only
        </label>

        <button type="submit" className="btn-secondary" style={{ padding: '10px 16px' }}>Apply</button>
      </form>

      {/* ── Results ──────────────────────────────────────────── */}
      {loading ? (
        <div style={{ padding: '60px', textAlign: 'center', color: 'var(--text-muted)' }}>Loading jobs…</div>
      ) : jobs.length === 0 ? (
        <div className="glass-panel" style={{ padding: '56px 40px', textAlign: 'center' }}>
          <Briefcase size={38} style={{ color: 'var(--text-muted)', marginBottom: '16px' }} />
          <h3 style={{ fontSize: '17px', fontWeight: 800, marginBottom: '8px' }}>No jobs yet</h3>

          {activeResume ? (
            <>
              <p style={{ fontSize: '13.5px', color: 'var(--text-secondary)', maxWidth: '430px',
                margin: '0 auto 20px', lineHeight: 1.6 }}>
                Press <strong>Fetch jobs</strong> to search using the skills from your active
                resume, then <strong>Match my resume</strong> to score each one.
              </p>
              <button className="btn-primary" onClick={handleSync} disabled={syncing}>
                <RefreshCw size={16} /><span>Fetch jobs</span>
              </button>
            </>
          ) : (
            <p style={{ fontSize: '13.5px', color: 'var(--text-secondary)', maxWidth: '440px',
              margin: '0 auto', lineHeight: 1.6 }}>
              Upload a resume and set it active, and job search will use its skills
              automatically. Or type a keyword in the search box above and press
              <strong> Fetch jobs</strong>.
            </p>
          )}
        </div>
      ) : (
        <>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            {jobs.map((job) => (
              <div key={job.job_id} className="glass-panel"
                onClick={() => openJob(job.job_id)}
                style={{ padding: '18px 20px', cursor: 'pointer', transition: 'border-color 0.18s ease' }}>
                <div style={{ display: 'flex', gap: '16px', alignItems: 'flex-start' }}>
                  <ScoreRing score={job.match_score} />

                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'baseline', gap: '10px', flexWrap: 'wrap' }}>
                      <h3 style={{ fontSize: '15.5px', fontWeight: 800, color: 'var(--text-primary)' }}>
                        {job.title}
                      </h3>
                      {job.is_remote && <span className="pill-badge pill-success">Remote</span>}
                      {job.employment_type && <span className="pill-badge">{job.employment_type}</span>}
                      {/* Fixtures are labelled on every card, not just in the
                          one-time sync notice. A missed notice previously meant
                          clicking Apply and landing on example.com with no
                          explanation — and worse, demoing samples as if live. */}
                      {job.source === 'sample' && (
                        <span className="pill-badge" style={{
                          backgroundColor: 'var(--warning-bg)',
                          border: '1px solid var(--warning-border)',
                          color: 'var(--warning)' }}>
                          SAMPLE
                        </span>
                      )}
                    </div>

                    <div style={{ display: 'flex', gap: '14px', flexWrap: 'wrap', marginTop: '6px',
                      fontSize: '12.5px', color: 'var(--text-secondary)' }}>
                      <span style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
                        <Building2 size={12} />{job.company}
                      </span>
                      {job.location && (
                        <span style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
                          <MapPin size={12} />{job.location}
                        </span>
                      )}
                      {job.salary && <span>{job.salary}</span>}
                    </div>

                    {job.matched_skills?.length > 0 && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', marginTop: '11px' }}>
                        {job.matched_skills.slice(0, 6).map((s) => (
                          <span key={s} className="pill-badge pill-success">{s}</span>
                        ))}
                        {job.missing_skills?.slice(0, 3).map((s) => (
                          <span key={s} className="pill-badge" style={{
                            backgroundColor: 'var(--warning-bg)',
                            border: '1px solid var(--warning-border)',
                            color: 'var(--text-secondary)' }}>+ {s}</span>
                        ))}
                      </div>
                    )}

                    {job.match_score === null && (
                      <p style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '10px' }}>
                        Not scored yet — press "Match my resume".
                      </p>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>

          {/* ── Pagination (REQ-5.3) ──────────────────────────── */}
          {pagination.total_pages > 1 && (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center',
              gap: '14px', marginTop: '22px' }}>
              <button className="btn-secondary" disabled={page <= 1}
                onClick={() => goToPage(page - 1)} style={{ padding: '9px 14px' }}>
                <ChevronLeft size={15} /><span>Previous</span>
              </button>
              <span style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>
                Page {pagination.page} of {pagination.total_pages} · {pagination.total} jobs
              </span>
              <button className="btn-secondary" disabled={page >= pagination.total_pages}
                onClick={() => goToPage(page + 1)} style={{ padding: '9px 14px' }}>
                <span>Next</span><ChevronRight size={15} />
              </button>
            </div>
          )}
        </>
      )}

      {/* ── Detail drawer (REQ-5.5) ──────────────────────────── */}
      {selected && (
        <div onClick={() => setSelected(null)}
          style={{ position: 'fixed', inset: 0, backgroundColor: 'rgba(0,0,0,0.6)',
            display: 'flex', justifyContent: 'flex-end', zIndex: 100 }}>
          <div onClick={(e) => e.stopPropagation()}
            style={{ width: 'min(560px, 100%)', height: '100%', overflowY: 'auto',
              backgroundColor: 'var(--bg-secondary)', borderLeft: '1px solid var(--border-color)',
              padding: '28px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '14px' }}>
              <div>
                <h2 style={{ fontSize: '20px', fontWeight: 800, marginBottom: '6px' }}>{selected.title}</h2>
                <p style={{ fontSize: '13.5px', color: 'var(--text-secondary)' }}>
                  {selected.company}{selected.location ? ` · ${selected.location}` : ''}
                </p>
              </div>
              <button onClick={() => setSelected(null)}
                style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)' }}>
                <X size={20} />
              </button>
            </div>

            {selected.match_score !== null && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '18px', margin: '22px 0',
                padding: '16px', borderRadius: '12px', backgroundColor: 'var(--bg-input)',
                border: '1px solid var(--border-color)' }}>
                <ScoreRing score={selected.match_score} size={72} />
                <div style={{ fontSize: '12.5px', color: 'var(--text-secondary)', lineHeight: 1.7 }}>
                  {/* SRS 5.4 Explainability: show the arithmetic, not just the total. */}
                  <div>Skill overlap: <strong style={{ color: 'var(--text-primary)' }}>
                    {selected.skill_overlap === null ? 'n/a' : `${selected.skill_overlap}%`}</strong> × 70%</div>
                  <div>Text similarity: <strong style={{ color: 'var(--text-primary)' }}>
                    {selected.tfidf_score}%</strong> × 30%</div>
                  <div style={{ marginTop: '4px', color: 'var(--text-muted)', fontSize: '11.5px' }}>
                    {selected.skill_overlap === null
                      ? 'No recognised skills in this listing, so the score is text similarity alone.'
                      : `= ${selected.match_score}% overall`}
                  </div>
                </div>
              </div>
            )}

            {selected.matched_skills?.length > 0 && (
              <div style={{ marginBottom: '16px' }}>
                <p style={{ fontSize: '12px', fontWeight: 700, color: 'var(--text-muted)',
                  textTransform: 'uppercase', letterSpacing: '0.5px', marginBottom: '8px' }}>
                  You have ({selected.matched_skills.length})
                </p>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                  {selected.matched_skills.map((s) => <span key={s} className="pill-badge pill-success">{s}</span>)}
                </div>
              </div>
            )}

            {selected.missing_skills?.length > 0 && (
              <div style={{ marginBottom: '20px' }}>
                <p style={{ fontSize: '12px', fontWeight: 700, color: 'var(--text-muted)',
                  textTransform: 'uppercase', letterSpacing: '0.5px', marginBottom: '8px' }}>
                  Missing ({selected.missing_skills.length})
                </p>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                  {selected.missing_skills.map((s) => (
                    <span key={s} className="pill-badge" style={{
                      backgroundColor: 'var(--warning-bg)', border: '1px solid var(--warning-border)',
                      color: 'var(--text-secondary)' }}>{s}</span>
                  ))}
                </div>
              </div>
            )}

            {selected.source === 'sample' ? (
              <div style={{ padding: '14px 16px', borderRadius: '11px', marginBottom: '22px',
                backgroundColor: 'var(--warning-bg)', border: '1px solid var(--warning-border)' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px' }}>
                  <Info size={15} style={{ color: 'var(--warning)' }} />
                  <strong style={{ fontSize: '13px' }}>Sample job — not a real listing</strong>
                </div>
                <p style={{ fontSize: '12.5px', color: 'var(--text-secondary)', lineHeight: 1.55 }}>
                  This is built-in test data, so its apply link goes to example.com, a reserved
                  domain for documentation. To fetch real listings, add <code>RAPIDAPI_KEY</code> to{' '}
                  <code>Backend/.env</code> and set <code>JSEARCH_MODE=live</code>.
                </p>
              </div>
            ) : (
              <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', marginBottom: '22px' }}>
                <a href={selected.job_url} target="_blank" rel="noopener noreferrer"
                  className="btn-primary" style={{ textDecoration: 'none' }}>
                  <ExternalLink size={15} /><span>Apply on the company site</span>
                </a>
                {/* Module 9 (REQ-13.2): the verdict is fetched from the server
                    rather than guessed here, so the blocked-domain list has
                    exactly one definition. A blocked URL shows the refusal as
                    a disabled button with its reason, instead of letting the
                    user click and then fail. */}
                <AutoApplyButton url={selected.job_url} jobId={selected.job_id} />
              </div>
            )}

            <div>
              <p style={{ fontSize: '12px', fontWeight: 700, color: 'var(--text-muted)',
                textTransform: 'uppercase', letterSpacing: '0.5px', marginBottom: '8px' }}>
                Description
              </p>
              <p style={{ fontSize: '13px', color: 'var(--text-secondary)', lineHeight: 1.7,
                whiteSpace: 'pre-wrap' }}>
                {selected.description || 'No description provided.'}
              </p>
            </div>
          </div>
        </div>
      )}
    </AppShell>
  );
};

/**
 * Auto-Apply entry point on a job (Module 9, SRS 4.13.2 step 1).
 *
 * Asks the server whether the URL may be scanned at all before offering the
 * button. REQ-13.2 says the refusal happens "before launching a browser" —
 * doing the check here as well means the user never clicks a button that was
 * always going to be refused, and the reason is on screen either way.
 */
const AutoApplyButton = ({ url, jobId }) => {
  const navigate = useNavigate();
  const [verdict, setVerdict] = useState(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const { data } = await api.post('/auto-apply/check', { url });
        if (!cancelled) setVerdict(data);
      } catch {
        if (!cancelled) setVerdict(null);
      }
    })();
    return () => { cancelled = true; };
  }, [url]);

  if (!verdict) return null;

  if (!verdict.allowed) {
    return (
      <button
        className="btn-secondary"
        disabled
        title={verdict.reason}
        style={{ cursor: 'not-allowed', opacity: 0.6 }}
      >
        <Sparkles size={15} /><span>Auto-Apply unavailable</span>
      </button>
    );
  }

  return (
    <button
      className="btn-secondary"
      onClick={() => navigate('/auto-apply', { state: { jobId } })}
      title="Meridian opens the form, fills what it knows, and never submits."
    >
      <Sparkles size={15} /><span>Auto-Apply</span>
    </button>
  );
};

export default Jobs;
