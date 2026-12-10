import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { motion } from 'motion/react';
import AppShell from '../components/AppShell';
import api, { apiErrorMessage } from '../services/api';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  SectionHeading,
  Skeleton,
  Stat,
} from '../components/ui';
import {
  ArrowRight,
  ArrowUpRight,
  Briefcase,
  FileText,
  Target,
  Upload,
  Sparkles,
  Layers,
} from 'lucide-react';

/**
 * Dashboard.
 *
 * ── EVERY NUMBER HERE IS FETCHED ────────────────────────────────────────
 *
 * The original version of this file was 830 lines that made no API calls at
 * all: the counts, the average score, three job cards with invented company
 * names, and a notification badge hardcoded to 4. It now reads from
 * GET /api/users/dashboard and GET /matches, and where a figure does not
 * exist it says so rather than showing a convincing fake.
 *
 * ── WHY THE COPY CHANGED ────────────────────────────────────────────────
 *
 * The "what happens next" panel used to explain the product in its own
 * implementation's words — the data provider by name, "70% skill overlap plus
 * 30% TF-IDF cosine similarity", and a list of requirement IDs. Those are
 * facts about the build, not about the person's job search, and a requirement
 * ID on a user's home screen is a document leaking into a product. The same
 * panel now says what to do next and why, in the language of someone looking
 * for work.
 */

const scoreTone = (n) => (n >= 80 ? 'positive' : n >= 60 ? 'accent' : n >= 40 ? 'caution' : 'neutral');
const scoreColour = (n) =>
  n >= 80 ? 'text-positive' : n >= 60 ? 'text-accent' : n >= 40 ? 'text-caution' : 'text-ink-2';

const Dashboard = () => {
  const navigate = useNavigate();
  const [stats, setStats] = useState(null);
  const [topMatches, setTopMatches] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    (async () => {
      try {
        const res = await api.get('/users/dashboard');
        if (res.data?.success) setStats(res.data.stats);

        // Best three matches for the active resume (REQ-6.7). A failure here
        // is non-fatal — the figures above still render.
        try {
          const m = await api.get('/matches?page_size=3');
          if (m.data?.success) setTopMatches(m.data.matches || []);
        } catch {
          /* no active resume, or nothing scored yet */
        }
      } catch (err) {
        setError(apiErrorMessage(err, 'Could not load your dashboard.'));
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  const resumeStats = stats?.resumes || { total: 0, processed: 0, pending: 0, failed: 0 };
  const activeResume = stats?.active_resume;
  const skillCount = activeResume?.skill_count ?? 0;
  const jobsReady = stats?.jobs?.available === true;
  const matchesReady = stats?.matches?.available === true;
  const gaps = stats?.matches?.top_gaps || [];

  /** The single most useful thing to do right now, given what exists. */
  const nextStep = !activeResume
    ? {
        title: 'Add your resume',
        body: 'Everything else works from it — the roles you are shown, the letters that get drafted, the skills you are told you are missing.',
        cta: 'Upload a resume',
        to: '/resume',
        icon: Upload,
      }
    : !matchesReady
    ? {
        title: 'Score your resume against open roles',
        body: `${activeResume.original_name} is ready with ${skillCount} skill${
          skillCount === 1 ? '' : 's'
        } read from it. Running a match ranks live listings by how well they fit, and names what each one is asking for that you have not listed.`,
        cta: 'Find matching jobs',
        to: '/jobs',
        icon: Target,
      }
    : {
        title: 'Turn a match into an application',
        body: 'Application Studio drafts a cover letter from your own experience for any role above, and the Communication Hub sends it from your own inbox.',
        cta: 'Open Application Studio',
        to: '/studio',
        icon: Layers,
      };

  const NextIcon = nextStep.icon;

  return (
    <AppShell
      title="Dashboard"
      subtitle="Where your search stands today."
      actions={
        <Button variant="secondary" onClick={() => navigate('/resume')}>
          <Upload className="size-4" aria-hidden />
          Manage resumes
        </Button>
      }
    >
      {error && (
        <Alert tone="error" className="mb-6" onDismiss={() => setError('')}>
          {error}
        </Alert>
      )}

      {/* ── Figures ──────────────────────────────────────────────── */}
      {loading ? (
        <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-[104px] rounded-lg" />
          ))}
        </div>
      ) : (
        <motion.div
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.4, ease: [0.22, 1, 0.36, 1] }}
          className="grid grid-cols-2 gap-3 xl:grid-cols-4"
        >
          <Stat
            icon={FileText}
            label="Resumes"
            value={resumeStats.total}
            sub={
              resumeStats.total === 0
                ? 'None uploaded yet'
                : `${resumeStats.processed} read${resumeStats.pending ? `, ${resumeStats.pending} in progress` : ''}`
            }
          />
          <Stat
            icon={Sparkles}
            label="Skills found"
            value={skillCount}
            tone={skillCount > 0 ? 'accent' : 'default'}
            sub={activeResume ? activeResume.original_name : 'Set a resume as active'}
          />
          <Stat
            icon={Briefcase}
            label="Jobs found"
            value={jobsReady ? stats.jobs.total : '—'}
            // The API field is `last_7_days`, not `recent` — reading the
            // wrong key renders the string "undefined in the last 7 days",
            // which React is perfectly happy to paint on the page.
            sub={jobsReady ? `${stats.jobs.last_7_days} in the last 7 days` : 'Nothing synced yet'}
          />
          <Stat
            icon={Target}
            label="Average fit"
            value={matchesReady ? `${stats.matches.average_score}%` : '—'}
            tone={matchesReady ? 'positive' : 'default'}
            sub={matchesReady ? `Across ${stats.matches.total} scored role${stats.matches.total === 1 ? '' : 's'}` : 'Run a match to see this'}
          />
        </motion.div>
      )}

      <div className="mt-5 grid gap-5 lg:grid-cols-[1.45fr_1fr]">
        {/* ── Top matches ────────────────────────────────────────── */}
        <section>
          <SectionHeading
            title="Best fits right now"
            description={matchesReady ? 'Ranked by how closely your skills line up.' : undefined}
            actions={
              topMatches.length > 0 && (
                <Button variant="ghost" size="sm" onClick={() => navigate('/jobs')}>
                  See all
                  <ArrowRight className="size-3.5" aria-hidden />
                </Button>
              )
            }
          />

          {loading ? (
            <div className="space-y-2.5">
              {Array.from({ length: 3 }).map((_, i) => (
                <Skeleton key={i} className="h-[72px] rounded-lg" />
              ))}
            </div>
          ) : topMatches.length === 0 ? (
            <EmptyState
              icon={Target}
              title="Nothing scored yet"
              description="Once a resume is active and jobs are synced, the roles that fit you best appear here in order."
              action="Go to Jobs & Matches"
              onAction={() => navigate('/jobs')}
            />
          ) : (
            <ul className="space-y-2.5">
              {topMatches.map((m, i) => (
                <motion.li
                  key={m.job_id}
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.35, delay: i * 0.05, ease: [0.22, 1, 0.36, 1] }}
                >
                  <Card
                    interactive
                    onClick={() => navigate('/jobs')}
                    className="flex items-center gap-4 px-4 py-3.5"
                  >
                    <div
                      className={`num w-12 shrink-0 text-[19px] leading-none ${scoreColour(m.match_score)}`}
                    >
                      {Math.round(m.match_score)}
                      <span className="text-[11px]">%</span>
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[13.5px] font-semibold text-ink">{m.title}</p>
                      <p className="truncate text-[11.5px] text-ink-3">
                        {m.company || 'Unknown company'}
                        {m.location ? ` · ${m.location}` : ''}
                      </p>
                    </div>
                    {m.missing_skills?.length > 0 && (
                      <Badge tone="clay" className="shrink-0">
                        {m.missing_skills.length} to learn
                      </Badge>
                    )}
                    <ArrowUpRight className="size-3.5 shrink-0 text-ink-3" aria-hidden />
                  </Card>
                </motion.li>
              ))}
            </ul>
          )}

          {gaps.length > 0 && (
            <div className="mt-5 rounded-lg border border-line bg-surface px-4 py-3.5">
              <p className="text-[12.5px] text-ink-2">
                Asked for most often, and not on your resume:
              </p>
              <div className="mt-2.5 flex flex-wrap gap-1.5">
                {gaps.map((g) => (
                  <Badge key={g.skill} tone="clay">
                    {g.skill}
                    <span className="num text-[10.5px] opacity-70">{g.job_count}</span>
                  </Badge>
                ))}
              </div>
            </div>
          )}
        </section>

        {/* ── What to do next ────────────────────────────────────── */}
        <aside>
          <SectionHeading title="Next step" />
          <Card className="overflow-hidden">
            <div className="border-b border-line bg-surface-2 px-5 py-4">
              <div className="flex items-start gap-3">
                <div className="grid size-8 shrink-0 place-items-center rounded-md border border-accent-line bg-accent-soft">
                  <NextIcon className="size-4 text-accent" aria-hidden />
                </div>
                <h3 className="font-display pt-0.5 text-[18px] leading-tight text-ink">
                  {nextStep.title}
                </h3>
              </div>
            </div>
            <div className="px-5 py-4">
              <p className="text-[12.5px] leading-relaxed text-ink-2">{nextStep.body}</p>
              <Button
                variant="primary"
                className="mt-4 w-full"
                onClick={() => navigate(nextStep.to)}
              >
                {nextStep.cta}
                <ArrowRight className="size-4" aria-hidden />
              </Button>
            </div>
          </Card>

          {resumeStats.failed > 0 && (
            <Alert tone="warning" className="mt-4" title="A resume could not be read">
              {resumeStats.failed} upload{resumeStats.failed === 1 ? '' : 's'} failed to parse. A
              scanned image of a CV has no text to extract — re-export it as a text PDF.
            </Alert>
          )}
        </aside>
      </div>
    </AppShell>
  );
};

export default Dashboard;
