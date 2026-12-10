import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { AnimatePresence, motion } from 'motion/react';
import AppShell from '../components/AppShell';
import api, { apiErrorMessage } from '../services/api';
import { Alert, Button, EmptyState, SkeletonRows } from '../components/ui';
import { cn } from '@/lib/utils';
import {
  Bell,
  BellOff,
  CheckCheck,
  FileText,
  Target,
  Mail,
  Sparkles,
  MessageSquare,
  Info,
  Trash2,
} from 'lucide-react';

/**
 * Notification centre — SRS 4.15 (REQ-15.2, REQ-15.3).
 *
 * ── WHY A FAILED LOAD KEEPS THE OLD LIST ────────────────────────────────
 *
 * SRS 4.15.2's exception flow: "The system shows an error message and keeps
 * the earlier list." So the error appears beside the list rather than
 * replacing it — `setItems` is not called on failure. Someone whose database
 * blinked for one poll should not watch their notifications vanish.
 *
 * ── WHY MARKING READ IS OPTIMISTIC ──────────────────────────────────────
 *
 * The row dims the instant it is clicked, before the request returns, because
 * the person is already navigating away to the linked page and a spinner on
 * a row they are leaving helps nobody. The next load corrects it if the write
 * failed.
 */

const ICONS = {
  resume: FileText,
  match: Target,
  email: Mail,
  application: FileText,
  auto_apply: Sparkles,
  lead: MessageSquare,
  system: Info,
};

/** Relative time, because "3 minutes ago" is read faster than a timestamp. */
function timeAgo(iso) {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return '';
  const secs = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (secs < 60) return 'just now';
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(iso).toLocaleDateString();
}

const Notifications = () => {
  const navigate = useNavigate();
  const [items, setItems] = useState([]);
  const [unread, setUnread] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const res = await api.get('/notifications', { params: { limit: 50 } });
      if (res.data?.success) {
        setItems(res.data.items || []);
        setUnread(res.data.unread || 0);
        setError('');
      }
    } catch (err) {
      // Deliberately does NOT clear items — see the header comment.
      setError(apiErrorMessage(err, 'Notifications could not be loaded.'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  // SRS 4.15.2 step 2: "marks it as read and opens the linked page".
  const open = async (n) => {
    if (!n.is_read) {
      setItems((prev) =>
        prev.map((x) => (x.notification_id === n.notification_id ? { ...x, is_read: true } : x))
      );
      setUnread((u) => Math.max(0, u - 1));
      try {
        const res = await api.put(`/notifications/${n.notification_id}/read`);
        if (res.data?.success) setUnread(res.data.unread);
      } catch {
        /* the optimistic update stands; the next load corrects it */
      }
    }
    if (n.link) navigate(n.link);
  };

  const markAll = async () => {
    setBusy(true);
    try {
      const res = await api.put('/notifications/read-all');
      if (res.data?.success) {
        setItems((prev) => prev.map((x) => ({ ...x, is_read: true })));
        setUnread(0);
        setError('');
      }
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not mark everything as read.'));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id, event) => {
    event.stopPropagation();
    try {
      const res = await api.delete(`/notifications/${id}`);
      if (res.data?.success) {
        setItems((prev) => prev.filter((x) => x.notification_id !== id));
        setUnread(res.data.unread);
      }
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not delete that notification.'));
    }
  };

  return (
    <AppShell
      title="Notifications"
      subtitle={
        unread > 0
          ? `${unread} unread. Work that finished while you were away.`
          : 'Work that finished while you were away.'
      }
      actions={
        <Button variant="secondary" onClick={markAll} disabled={busy || unread === 0}>
          <CheckCheck className="size-4" aria-hidden />
          Mark all as read
        </Button>
      }
    >
      {error && (
        <Alert tone="error" className="mb-5" onDismiss={() => setError('')}>
          {error}
        </Alert>
      )}

      {loading && items.length === 0 ? (
        <SkeletonRows rows={4} />
      ) : items.length === 0 ? (
        /* SRS 4.15.2 alternate flow: this exact wording. */
        <EmptyState
          icon={BellOff}
          title="No notifications yet."
          description="Meridian tells you here when a tailored resume is ready, bulk matching finishes, your inbox is synced, or an application email goes out."
        />
      ) : (
        <ul className="space-y-2">
          <AnimatePresence initial={false}>
            {items.map((n, i) => {
              const Icon = ICONS[n.type] || Bell;
              return (
                <motion.li
                  key={n.notification_id}
                  layout
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, height: 0, marginBottom: 0 }}
                  transition={{ duration: 0.25, delay: Math.min(i, 8) * 0.02, ease: [0.22, 1, 0.36, 1] }}
                >
                  <div
                    onClick={() => open(n)}
                    role={n.link ? 'button' : undefined}
                    tabIndex={n.link ? 0 : undefined}
                    onKeyDown={(e) => n.link && e.key === 'Enter' && open(n)}
                    className={cn(
                      'group flex items-start gap-3.5 rounded-lg border bg-surface px-4 py-3.5',
                      'transition-colors duration-150',
                      n.link && 'cursor-pointer hover:bg-surface-2',
                      n.is_read ? 'border-line' : 'border-accent-line'
                    )}
                  >
                    <div
                      className={cn(
                        'grid size-8 shrink-0 place-items-center rounded-md border',
                        n.is_read
                          ? 'border-line bg-surface-2 text-ink-3'
                          : 'border-accent-line bg-accent-soft text-accent'
                      )}
                    >
                      <Icon className="size-3.5" aria-hidden />
                    </div>

                    <div className="min-w-0 flex-1">
                      <div className="flex items-baseline justify-between gap-3">
                        <p
                          className={cn(
                            'truncate text-[13.5px]',
                            n.is_read ? 'font-medium text-ink-2' : 'font-semibold text-ink'
                          )}
                        >
                          {n.title}
                        </p>
                        <span className="num shrink-0 text-[10.5px] text-ink-3">
                          {timeAgo(n.created_at)}
                        </span>
                      </div>
                      {n.message && (
                        <p className="mt-1 text-[12.5px] leading-relaxed text-ink-2">{n.message}</p>
                      )}
                    </div>

                    <button
                      onClick={(e) => remove(n.notification_id, e)}
                      title="Delete"
                      aria-label={`Delete notification: ${n.title}`}
                      className="shrink-0 rounded p-1 text-ink-3 opacity-0 transition-all hover:text-critical focus-visible:opacity-100 group-hover:opacity-100"
                    >
                      <Trash2 className="size-3.5" aria-hidden />
                    </button>
                  </div>
                </motion.li>
              );
            })}
          </AnimatePresence>
        </ul>
      )}
    </AppShell>
  );
};

export default Notifications;
