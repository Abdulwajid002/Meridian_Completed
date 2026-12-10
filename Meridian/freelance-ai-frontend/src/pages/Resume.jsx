import React, { useState, useEffect, useRef, useCallback } from 'react';
import AppShell from '../components/AppShell';
import api, { apiErrorMessage } from '../services/api';
import {
  Upload,
  CheckCircle2,
  Clock,
  Trash2,
  Plus,
  Download,
  AlertCircle,
  FileText,
  X,
  Loader2,
  Info,
} from 'lucide-react';

/**
 * Resume manager.
 *
 * WHAT CHANGED AND WHY
 *
 * 1. THE FAKE SKILLS ARE GONE. The old code ended its skills chain with:
 *
 *      : ['React', 'TypeScript', 'Node.js', 'PostgreSQL', 'REST APIs',
 *         'Python', 'Git', 'Docker'];
 *
 *    so whenever extraction returned nothing, the page displayed eight
 *    invented skills as though they had been parsed from the user's CV. In a
 *    viva, uploading the examiner's own resume would have shown them these.
 *    There is now a real empty state instead.
 *
 * 2. The hardcoded education block ("BS Computer Science · SZABIST ·
 *    2022 – 2026") is gone. It was presented as resume content for every user.
 *
 * 3. Manual skills persist. handleAddSkill wrote to React state only, so they
 *    vanished on refresh — and once one existed, `skills.length > 0` hid every
 *    extracted skill. They now go to POST /api/resume/:id/skills and are shown
 *    alongside extracted skills, visually distinguished by origin.
 *
 * 4. The download button works. It had no onClick at all.
 *
 * 5. Polling is bounded. The old effect depended on [resumes, selectedResume],
 *    and each poll replaced `resumes` with a new array, so the interval was
 *    torn down and rebuilt on every tick — and it polled forever if the AI
 *    service was down. It now runs on a fixed interval with an attempt cap.
 */

const POLL_INTERVAL_MS = 2500;
const MAX_POLL_ATTEMPTS = 24; // ~60 seconds

const STATUS_META = {
  processed: { label: 'Parsed', icon: CheckCircle2, cls: 'pill-success' },
  pending: { label: 'Parsing…', icon: Loader2, cls: 'pill-warning' },
  failed: { label: 'Extraction failed', icon: AlertCircle, cls: 'pill-danger' },
};

const Resume = () => {
  const fileInputRef = useRef(null);
  const pollAttemptsRef = useRef(0);

  const [resumes, setResumes] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [newSkill, setNewSkill] = useState('');
  const [addingSkill, setAddingSkill] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pollTimedOut, setPollTimedOut] = useState(false);

  const selectedResume = resumes.find((r) => r.resume_id === selectedId) || null;

  const fetchResumes = useCallback(async (selectFirst = false) => {
    try {
      const res = await api.get('/resume');
      if (res.data?.success) {
        const list = res.data.resumes || [];
        setResumes(list);
        if (selectFirst || list.length === 0) {
          const active = list.find((r) => r.is_active) || list[0] || null;
          setSelectedId(active ? active.resume_id : null);
        }
        return list;
      }
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not load your resumes.'));
    }
    return [];
  }, []);

  useEffect(() => {
    (async () => {
      await fetchResumes(true);
      setLoading(false);
    })();
  }, [fetchResumes]);

  // Poll while anything is still parsing — with a hard cap, so a dead AI
  // service produces a clear message instead of an infinite request loop.
  useEffect(() => {
    const hasPending = resumes.some((r) => r.status === 'pending');

    if (!hasPending) {
      pollAttemptsRef.current = 0;
      return undefined;
    }

    if (pollAttemptsRef.current >= MAX_POLL_ATTEMPTS) {
      setPollTimedOut(true);
      return undefined;
    }

    const interval = setInterval(async () => {
      pollAttemptsRef.current += 1;

      if (pollAttemptsRef.current > MAX_POLL_ATTEMPTS) {
        clearInterval(interval);
        setPollTimedOut(true);
        return;
      }

      try {
        const res = await api.get('/resume');
        if (res.data?.success) setResumes(res.data.resumes || []);
      } catch {
        // Transient failures are expected while polling; the cap ends it.
      }
    }, POLL_INTERVAL_MS);

    return () => clearInterval(interval);
    // Intentionally keyed on the pending flag only, not on `resumes` itself:
    // depending on the array rebuilt the interval on every single poll.
  }, [resumes.some((r) => r.status === 'pending')]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleFileUpload = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const formData = new FormData();
    formData.append('resume', file);

    setUploading(true);
    setError('');
    setNotice('');
    setPollTimedOut(false);
    pollAttemptsRef.current = 0;

    try {
      const res = await api.post('/resume/upload', formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });

      if (res.data?.success) {
        // SRS 2.5: DOC and DOCX are stored but not parsed. The backend says so
        // in `notice`; the old UI just let the resume silently go 'failed'.
        if (res.data.notice) setNotice(res.data.notice);
        await fetchResumes(true);
      }
    } catch (err) {
      setError(apiErrorMessage(err, 'Upload failed. PDF, DOC or DOCX, up to 5 MB.'));
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleActivate = async (resumeId) => {
    setError('');
    try {
      await api.patch(`/resume/${resumeId}/activate`);
      await fetchResumes();
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not activate that resume.'));
    }
  };

  const handleDelete = async (resumeId) => {
    if (!window.confirm('Delete this resume? This cannot be undone.')) return;
    setError('');
    try {
      await api.delete(`/resume/${resumeId}`);
      const list = await fetchResumes();
      if (resumeId === selectedId) {
        setSelectedId(list.find((r) => r.is_active)?.resume_id ?? list[0]?.resume_id ?? null);
      }
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not delete that resume.'));
    }
  };

  /** REQ-4.7: download. The button previously had no handler at all. */
  const handleDownload = async (resume) => {
    setError('');
    try {
      // Authenticated blob request — the file is no longer served from a public
      // static mount, so it must go through the axios client with the JWT.
      const res = await api.get(`/resume/${resume.resume_id}/download`, {
        responseType: 'blob',
      });

      const url = window.URL.createObjectURL(new Blob([res.data]));
      const link = document.createElement('a');
      link.href = url;
      link.download = resume.original_name || 'resume.pdf';
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.URL.revokeObjectURL(url);
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not download that file.'));
    }
  };

  /** REQ-4.7: add a skill, persisted server-side. */
  const handleAddSkill = async (e) => {
    e.preventDefault();
    const skill = newSkill.trim();
    if (!skill || !selectedResume) return;

    setAddingSkill(true);
    setError('');

    try {
      await api.post(`/resume/${selectedResume.resume_id}/skills`, { skill });
      setNewSkill('');
      await fetchResumes();
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not add that skill.'));
    } finally {
      setAddingSkill(false);
    }
  };

  const handleRemoveSkill = async (skill) => {
    if (!selectedResume) return;
    setError('');
    try {
      await api.delete(
        `/resume/${selectedResume.resume_id}/skills/${encodeURIComponent(skill)}`
      );
      await fetchResumes();
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not remove that skill.'));
    }
  };

  const extractedSkills = selectedResume?.extracted_skills || [];
  const manualSkills = selectedResume?.manual_skills || [];
  const totalSkills = extractedSkills.length + manualSkills.length;

  return (
    <AppShell
      title="Resume Manager"
      subtitle="Upload a PDF resume. Skills are extracted automatically and drive every match."
      actions={
        <>
          <input
            ref={fileInputRef}
            type="file"
            accept=".pdf,.doc,.docx"
            onChange={handleFileUpload}
            style={{ display: 'none' }}
          />
          <button
            className="btn-primary"
            onClick={() => fileInputRef.current?.click()}
            disabled={uploading}
          >
            {uploading ? <Loader2 size={16} className="spin" /> : <Upload size={16} />}
            <span>{uploading ? 'Uploading…' : 'Upload resume'}</span>
          </button>
        </>
      }
    >
      {/* ── Alerts ──────────────────────────────────────────── */}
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
          <AlertCircle size={17} style={{ color: 'var(--danger)', flexShrink: 0 }} />
          <span style={{ fontSize: '13.5px', color: 'var(--text-primary)', flex: 1 }}>{error}</span>
          <button
            onClick={() => setError('')}
            style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)' }}
          >
            <X size={15} />
          </button>
        </div>
      )}

      {notice && (
        <div
          className="glass-panel"
          style={{
            padding: '14px 18px',
            marginBottom: '20px',
            borderColor: 'var(--warning-border)',
            backgroundColor: 'var(--warning-bg)',
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
          }}
        >
          <Info size={17} style={{ color: 'var(--warning)', flexShrink: 0 }} />
          <span style={{ fontSize: '13.5px', color: 'var(--text-primary)', flex: 1 }}>{notice}</span>
          <button
            onClick={() => setNotice('')}
            style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)' }}
          >
            <X size={15} />
          </button>
        </div>
      )}

      {pollTimedOut && (
        <div
          className="glass-panel"
          style={{
            padding: '14px 18px',
            marginBottom: '20px',
            borderColor: 'var(--warning-border)',
            backgroundColor: 'var(--warning-bg)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '6px' }}>
            <AlertCircle size={17} style={{ color: 'var(--warning)' }} />
            <strong style={{ fontSize: '13.5px' }}>Parsing is taking longer than expected</strong>
          </div>
          <p style={{ fontSize: '12.5px', color: 'var(--text-secondary)', lineHeight: 1.55 }}>
            The AI service may not be running. Start it with{' '}
            <code style={{ color: 'var(--accent-primary)' }}>cd freelance-assistant-ai &amp;&amp; python main.py</code>{' '}
            and check the backend terminal for errors, then refresh this page.
          </p>
        </div>
      )}

      {loading ? (
        <div style={{ padding: '60px', textAlign: 'center', color: 'var(--text-muted)' }}>
          Loading your resumes…
        </div>
      ) : resumes.length === 0 ? (
        /* ── Genuine empty state ───────────────────────────── */
        <div
          className="glass-panel"
          style={{ padding: '60px 40px', textAlign: 'center' }}
        >
          <FileText size={40} style={{ color: 'var(--text-muted)', marginBottom: '18px' }} />
          <h3 style={{ fontSize: '18px', fontWeight: 800, marginBottom: '8px' }}>
            No resume uploaded yet
          </h3>
          <p
            style={{
              fontSize: '13.5px',
              color: 'var(--text-secondary)',
              maxWidth: '420px',
              margin: '0 auto 22px',
              lineHeight: 1.6,
            }}
          >
            Upload a PDF resume to get started. Meridian extracts your skills automatically, and
            those skills drive job discovery and match scoring.
          </p>
          <button className="btn-primary" onClick={() => fileInputRef.current?.click()}>
            <Upload size={16} />
            <span>Upload your first resume</span>
          </button>
        </div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 380px', gap: '22px' }}>
          {/* ── Resume list ─────────────────────────────────── */}
          <div className="glass-panel" style={{ padding: '22px' }}>
            <h2 style={{ fontSize: '15px', fontWeight: 800, marginBottom: '16px' }}>
              Your resumes ({resumes.length})
            </h2>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              {resumes.map((r) => {
                const meta = STATUS_META[r.status] || STATUS_META.failed;
                const StatusIcon = meta.icon;
                const isSelected = r.resume_id === selectedId;
                const skillCount =
                  (r.extracted_skills?.length || 0) + (r.manual_skills?.length || 0);

                return (
                  <div
                    key={r.resume_id}
                    onClick={() => setSelectedId(r.resume_id)}
                    style={{
                      padding: '15px 17px',
                      borderRadius: '12px',
                      cursor: 'pointer',
                      border: `1px solid ${isSelected ? 'var(--border-focus)' : 'var(--border-color)'}`,
                      backgroundColor: isSelected ? 'var(--bg-elevated)' : 'var(--bg-input)',
                      transition: 'all 0.18s ease',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'flex-start',
                        justifyContent: 'space-between',
                        gap: '12px',
                        marginBottom: '10px',
                      }}
                    >
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div
                          style={{
                            fontSize: '14px',
                            fontWeight: 700,
                            color: 'var(--text-primary)',
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {r.original_name}
                        </div>
                        <div style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '3px' }}>
                          Uploaded {new Date(r.uploaded_at).toLocaleDateString()}
                          {r.status === 'processed' && ` · ${skillCount} skills`}
                        </div>
                      </div>

                      {r.is_active && (
                        <span className="pill-badge pill-accent" style={{ flexShrink: 0 }}>
                          Active
                        </span>
                      )}
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <span className={`pill-badge ${meta.cls}`}>
                        <StatusIcon size={11} />
                        {meta.label}
                      </span>

                      {!r.is_active && (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            handleActivate(r.resume_id);
                          }}
                          style={{
                            background: 'none',
                            border: 'none',
                            cursor: 'pointer',
                            fontSize: '11.5px',
                            fontWeight: 600,
                            fontFamily: 'inherit',
                            color: 'var(--accent-primary)',
                            padding: '4px 6px',
                          }}
                        >
                          Set active
                        </button>
                      )}

                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          handleDownload(r);
                        }}
                        title="Download the stored file"
                        style={{
                          background: 'none',
                          border: 'none',
                          cursor: 'pointer',
                          color: 'var(--text-muted)',
                          padding: '4px 6px',
                          display: 'flex',
                          alignItems: 'center',
                        }}
                      >
                        <Download size={14} />
                      </button>

                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          handleDelete(r.resume_id);
                        }}
                        title="Delete this resume"
                        style={{
                          background: 'none',
                          border: 'none',
                          cursor: 'pointer',
                          color: 'var(--danger)',
                          padding: '4px 6px',
                          display: 'flex',
                          alignItems: 'center',
                          marginLeft: 'auto',
                        }}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* ── Skills panel ────────────────────────────────── */}
          <div className="glass-panel" style={{ padding: '22px', alignSelf: 'start' }}>
            <h2 style={{ fontSize: '15px', fontWeight: 800, marginBottom: '4px' }}>
              Extracted skills
            </h2>
            <p style={{ fontSize: '12px', color: 'var(--text-muted)', marginBottom: '18px' }}>
              {selectedResume ? selectedResume.original_name : 'Select a resume'}
            </p>

            {!selectedResume ? (
              <p style={{ fontSize: '13px', color: 'var(--text-muted)' }}>
                Choose a resume to see its skills.
              </p>
            ) : selectedResume.status === 'pending' ? (
              <div style={{ padding: '24px 0', textAlign: 'center' }}>
                <Clock size={26} style={{ color: 'var(--warning)', marginBottom: '10px' }} />
                <p style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>
                  Extracting text and skills…
                </p>
              </div>
            ) : selectedResume.status === 'failed' ? (
              /* Honest failure state. The old UI showed eight fake skills here. */
              <div
                style={{
                  padding: '18px',
                  borderRadius: '10px',
                  backgroundColor: 'var(--danger-bg)',
                  border: '1px solid var(--danger-border)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
                  <AlertCircle size={16} style={{ color: 'var(--danger)' }} />
                  <strong style={{ fontSize: '13px' }}>Could not extract skills</strong>
                </div>
                <p style={{ fontSize: '12.5px', color: 'var(--text-secondary)', lineHeight: 1.55 }}>
                  This usually means the PDF is a scanned image with no text layer, or the file is a
                  DOC/DOCX, which is stored but not parsed. Upload a PDF with selectable text, or
                  add your skills manually below.
                </p>
              </div>
            ) : totalSkills === 0 ? (
              /* Parsed successfully but genuinely found nothing. Say so. */
              <div
                style={{
                  padding: '18px',
                  borderRadius: '10px',
                  backgroundColor: 'var(--bg-input)',
                  border: '1px dashed var(--border-color)',
                }}
              >
                <p style={{ fontSize: '12.5px', color: 'var(--text-secondary)', lineHeight: 1.55 }}>
                  No recognised skills were found in this resume. The skill dictionary covers around
                  90 common technical skills — add anything it missed using the field below.
                </p>
              </div>
            ) : (
              <>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '7px', marginBottom: '16px' }}>
                  {extractedSkills.map((skill) => (
                    <span key={`e-${skill}`} className="pill-badge pill-accent">
                      {skill}
                    </span>
                  ))}

                  {/* Manual skills are visually distinct, so nobody mistakes
                      what they typed for what the parser found. */}
                  {manualSkills.map((skill) => (
                    <span
                      key={`m-${skill}`}
                      className="pill-badge"
                      style={{
                        backgroundColor: 'var(--bg-elevated)',
                        color: 'var(--text-secondary)',
                        border: '1px dashed var(--border-color)',
                        gap: '5px',
                      }}
                    >
                      {skill}
                      <button
                        onClick={() => handleRemoveSkill(skill)}
                        title="Remove"
                        style={{
                          background: 'none',
                          border: 'none',
                          cursor: 'pointer',
                          color: 'var(--text-muted)',
                          display: 'flex',
                          padding: 0,
                        }}
                      >
                        <X size={11} />
                      </button>
                    </span>
                  ))}
                </div>

                <p style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginBottom: '16px' }}>
                  {extractedSkills.length} extracted from the file
                  {manualSkills.length > 0 && ` · ${manualSkills.length} added by you (dashed)`}
                </p>
              </>
            )}

            {/* Manual skill entry — now persisted */}
            {selectedResume && (
              <form onSubmit={handleAddSkill} style={{ display: 'flex', gap: '8px', marginTop: '6px' }}>
                <input
                  type="text"
                  value={newSkill}
                  onChange={(e) => setNewSkill(e.target.value)}
                  placeholder="Add a skill, e.g. GraphQL"
                  maxLength={60}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    padding: '10px 13px',
                    borderRadius: '9px',
                    fontSize: '13px',
                    fontFamily: 'inherit',
                    border: '1px solid var(--border-color)',
                    backgroundColor: 'var(--bg-input)',
                    color: 'var(--text-primary)',
                    outline: 'none',
                  }}
                />
                <button
                  type="submit"
                  className="btn-secondary"
                  disabled={addingSkill || !newSkill.trim()}
                  style={{ padding: '10px 14px' }}
                >
                  <Plus size={15} />
                </button>
              </form>
            )}
          </div>
        </div>
      )}
    </AppShell>
  );
};

export default Resume;
