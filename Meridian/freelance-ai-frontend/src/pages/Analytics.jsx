import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { motion } from 'motion/react';
import AppShell from '../components/AppShell';
import api, { apiErrorMessage } from '../services/api';
import {
  Alert,
  Badge,
  Bar,
  Button,
  Card,
  EmptyState,
  SectionHeading,
  Skeleton,
  Stat,
} from '../components/ui';
import {
  Award,
  BarChart2,
  FileText,
  RefreshCw,
  Target,
  TrendingUp,
  ArrowUpRight,
} from 'lucide-react';

/**
 * Analytics and skill gaps — SRS 4.16 (REQ-16.1 … REQ-16.5).
 *
 * ── WHY THE CHART IS DRAWN BY HAND ──────────────────────────────────────
 *
 * Five bars and a count do not need a charting library. Recharts would add
 * ~90 KB, bring its own colour and font conventions, and then have to be
 * fought back into this design system. A div with a width and one Framer
 * Motion transition is less code, inherits the palette for free, and works
 * in both themes without a second theme definition.
 *
 * ── WHY EACH SECTION HAS ITS OWN EMPTY STATE ────────────────────────────
 *
 * REQ-16.5 asks for "a helpful empty state when no data exists", and one
 * page-level empty state would be wrong: a person can easily have saved
 * applications but no matches, or matches but no applications. The API
 * returns `available` and a `next_step` sentence per section, so each panel
 * can name the one thing that would fill it.
 */

const BAND_TONE = {
  '0–19': 'critical',
  '20–39': 'critical',
  '40–59': 'caution',
  '60–79': 'accent',
  '80–100': 'positive',
};

const STATUS_TONE = {
  draft: 'neutral',
  sent: 'accent',
  interviewing: 'positive',
  archived: 'neutral',
};

const Analytics = () => {
  const navigate = useNavigate();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = async () => {
    setLoading(true);
    setError('');
    try {
      const res = await api.get('/analytics');
      if (res.data?.success) setData(res.data);
      else setError('System temporarily unavailable. Please try again later.');
    } catch (err) {
      // SRS 4.16.2's exception flow specifies this sentence; the server sends
      // it on a 503 and apiErrorMessage surfaces it unchanged.
      setError(apiErrorMessage(err, 'System temporarily unavailable. Please try again later.'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const dist = data?.score_distribution;
  const top = data?.top_opportunities;
  const gaps = data?.skill_gaps;
  const apps = data?.applications;

  const maxBand = dist ? Math.max(1, ...dist.bands.map((b) => b.count)) : 1;
  const maxGap = gaps?.gaps?.length ? Math.max(1, ...gaps.gaps.map((g) => g.job_count)) : 1;

  return (
    <AppShell
      title="Analytics"
      subtitle="How your resume scores, what employers keep asking for, and where your applications stand."
      actions={
        <Button variant="secondary" onClick={load} disabled={loading}>
          <RefreshCw className={`size-4 ${loading ? 'animate-spin' : ''}`} aria-hidden />
          Refresh
        </Button>
      }
    >
      {error && (
        <Alert tone="error" className="mb-6" onDismiss={() => setError('')}>
          {error}
        </Alert>
      )}

      {loading && !data ? (
        <div className="space-y-5">
          <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} className="h-[104px] rounded-lg" />
            ))}
          </div>
          <Skeleton className="h-[260px] rounded-lg" />
        </div>
      ) : data ? (
        <div className="space-y-6">
          {/* ── Headline figures ──────────────────────────────── */}
          <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
            <Stat icon={Target} label="Roles scored" value={dist?.total ?? 0} />
            <Stat
              icon={TrendingUp}
              label="Average fit"
              value={dist?.available ? `${dist.average}%` : '—'}
              tone={dist?.available ? 'accent' : 'default'}
            />
            <Stat
              icon={Award}
              label="Best fit"
              value={dist?.available ? `${dist.best}%` : '—'}
              tone={dist?.available ? 'positive' : 'default'}
            />
            <Stat icon={FileText} label="Applications" value={apps?.total ?? 0} />
          </div>

          {/* ── REQ-16.1 — distribution ───────────────────────── */}
          <section>
            <SectionHeading
              title="How your scores are spread"
              description="Every band is shown, including the empty ones."
            />
            <Card>
              {!dist?.available ? (
                <div className="p-5">
                  <EmptyState
                    icon={BarChart2}
                    title="Nothing scored yet"
                    description={dist?.next_step || 'No match results yet.'}
                    action="Go to Jobs & Matches"
                    onAction={() => navigate('/jobs')}
                  />
                </div>
              ) : (
                <div className="space-y-3.5 p-5">
                  {dist.bands.map((band, i) => (
                    <div key={band.label} className="flex items-center gap-4">
                      <span className="num w-[58px] shrink-0 text-right text-[11.5px] text-ink-2">
                        {band.label}
                      </span>
                      <Bar
                        percent={(band.count / maxBand) * 100}
                        tone={band.count === 0 ? 'muted' : BAND_TONE[band.label]}
                        delay={i * 0.06}
                        className="h-2.5"
                      />
                      <span className="num w-[62px] shrink-0 text-[11.5px] text-ink-3">
                        {band.count === 0 ? '—' : `${band.count} · ${band.percent}%`}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </Card>
          </section>

          <div className="grid gap-6 lg:grid-cols-2">
            {/* ── REQ-16.2 — top opportunities ───────────────── */}
            <section>
              <SectionHeading title="Worth your time first" />
              {!top?.available ? (
                <EmptyState
                  icon={Target}
                  title="Nothing ranked yet"
                  description={top?.next_step || 'No matches to rank.'}
                  action="Go to Jobs & Matches"
                  onAction={() => navigate('/jobs')}
                />
              ) : (
                <ul className="space-y-2">
                  {top.items.map((job, i) => (
                    <motion.li
                      key={job.job_id}
                      initial={{ opacity: 0, y: 8 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{ duration: 0.3, delay: i * 0.035, ease: [0.22, 1, 0.36, 1] }}
                    >
                      <Card
                        interactive
                        onClick={() => navigate('/jobs')}
                        className="flex items-center gap-3.5 px-4 py-3"
                      >
                        <span className="num w-5 shrink-0 text-[11.5px] text-ink-3">{i + 1}</span>
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-[13px] font-medium text-ink">{job.title}</p>
                          <p className="truncate text-[11.5px] text-ink-3">
                            {job.company_name || 'Unknown company'}
                            {job.location ? ` · ${job.location}` : ''}
                            {job.saved_documents > 0
                              ? ` · ${job.saved_documents} saved`
                              : ''}
                          </p>
                        </div>
                        <Badge
                          tone={
                            job.match_score >= 80
                              ? 'positive'
                              : job.match_score >= 60
                              ? 'accent'
                              : 'neutral'
                          }
                          className="shrink-0"
                        >
                          <span className="num">{Math.round(job.match_score)}%</span>
                        </Badge>
                        <ArrowUpRight className="size-3.5 shrink-0 text-ink-3" aria-hidden />
                      </Card>
                    </motion.li>
                  ))}
                </ul>
              )}
            </section>

            {/* ── REQ-16.3 — skill gaps ──────────────────────── */}
            <section>
              <SectionHeading
                title="What you are missing"
                description={
                  gaps?.available
                    ? `Counted across ${gaps.total_matches} scored role${gaps.total_matches === 1 ? '' : 's'}.`
                    : undefined
                }
              />
              {!gaps?.available ? (
                <EmptyState
                  icon={TrendingUp}
                  title="No gaps to show"
                  description={gaps?.next_step || 'Run matching to see which skills come up most.'}
                  action="Go to Jobs & Matches"
                  onAction={() => navigate('/jobs')}
                />
              ) : (
                <Card className="p-5">
                  <div className="space-y-3">
                    {gaps.gaps.map((gap, i) => (
                      <div key={gap.skill} className="flex items-center gap-3.5">
                        <span
                          className="w-[104px] shrink-0 truncate text-[12.5px] font-medium text-ink"
                          title={gap.skill}
                        >
                          {gap.skill}
                        </span>
                        <Bar
                          percent={(gap.job_count / maxGap) * 100}
                          tone="clay"
                          delay={i * 0.04}
                        />
                        <span className="num w-14 shrink-0 text-right text-[11.5px] text-ink-3">
                          {gap.job_count} job{gap.job_count === 1 ? '' : 's'}
                        </span>
                      </div>
                    ))}
                  </div>
                  <p className="mt-4 border-t border-line pt-3.5 text-[11.5px] leading-relaxed text-ink-3">
                    The one at the top is the single addition that would move the most matches.
                  </p>
                </Card>
              )}
            </section>
          </div>

          {/* ── REQ-16.4 — applications ───────────────────────── */}
          <section>
            <SectionHeading title="Where your applications stand" />
            {!apps?.available ? (
              <EmptyState
                icon={FileText}
                title="Nothing saved yet"
                description={apps?.next_step || 'Generate a cover letter to start tracking.'}
                action="Open Application Studio"
                onAction={() => navigate('/studio')}
              />
            ) : (
              <Card className="p-5">
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  {apps.by_status.map((s) => (
                    <div key={s.status} className="rounded-md border border-line bg-surface-inset p-3.5">
                      <div className="num text-[22px] leading-none text-ink">{s.count}</div>
                      <div className="mt-1.5 flex items-center gap-1.5">
                        <Badge tone={STATUS_TONE[s.status]}>{s.status}</Badge>
                        {s.percent > 0 && (
                          <span className="num text-[10.5px] text-ink-3">{s.percent}%</span>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
                {apps.by_type?.length > 0 && (
                  <div className="mt-4 flex flex-wrap items-center gap-1.5 border-t border-line pt-4">
                    <span className="eyebrow mr-1">By type</span>
                    {apps.by_type.map((t) => (
                      <Badge key={t.type}>
                        {t.type.replace(/_/g, ' ')}
                        <span className="num opacity-70">{t.count}</span>
                      </Badge>
                    ))}
                  </div>
                )}
              </Card>
            )}
          </section>

          <p className="pt-1 text-center text-[11.5px] text-ink-3">
            {data.active_resume
              ? `Based on ${data.active_resume.original_name}.`
              : 'No active resume — upload one to see match statistics.'}
          </p>
        </div>
      ) : null}
    </AppShell>
  );
};

export default Analytics;
