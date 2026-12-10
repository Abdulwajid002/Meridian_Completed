import React, { useEffect, useState, useCallback } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { AnimatePresence, motion } from 'motion/react';
import { useAuth } from '../context/AuthContext';
import ThemeToggle from './ThemeToggle';
import Junni from './Junni';
import { Brand } from './brand';
import api from '../services/api';
import { cn } from '@/lib/utils';
import {
  LayoutDashboard,
  FileText,
  Briefcase,
  Layers,
  Mail,
  MessageSquare,
  Sparkles,
  BarChart2,
  Bell,
  User,
  LogOut,
  Lock,
  Menu,
  X,
} from 'lucide-react';

/**
 * The application frame: sidebar, header, content well.
 *
 * ── WHY THE NAV IS GROUPED ──────────────────────────────────────────────
 *
 * Ten flat entries is a list to read; four groups of two or three is a
 * structure to recognise. The grouping follows the actual order of the work
 * — prepare, find, apply, review — so the sidebar doubles as an explanation
 * of what the product does, which matters on a tool most people open for the
 * first time in the middle of a stressful week.
 *
 * ── NAV HONESTY ─────────────────────────────────────────────────────────
 *
 * Nothing unbuilt is rendered as a link. Every entry here is real; the
 * `ready: false` branch is kept because the next person to add a section
 * should have somewhere obvious to put it that does not lie to the user.
 *
 * ── MOBILE ──────────────────────────────────────────────────────────────
 *
 * Below `lg` the sidebar becomes a drawer. It closes on navigation and on
 * Escape, and the body is locked while it is open — without the lock, the
 * page behind scrolls under the user's finger and the drawer feels broken.
 */

const NAV_GROUPS = [
  {
    label: 'Prepare',
    items: [
      { icon: LayoutDashboard, label: 'Dashboard', path: '/dashboard', ready: true },
      { icon: FileText, label: 'Resume', path: '/resume', ready: true },
    ],
  },
  {
    label: 'Find work',
    items: [
      { icon: Briefcase, label: 'Jobs & Matches', path: '/jobs', ready: true },
      // Module 8 lives INSIDE the Jobs page, because SRS 4.12.2 step 1 puts
      // it there: "The user opens the WhatsApp section on the Jobs page and
      // clicks Connect". The hash jumps straight to that section and opens
      // it, so the feature is one click from the sidebar without inventing a
      // second route the SRS does not describe.
      { icon: MessageSquare, label: 'WhatsApp Leads', path: '/jobs#whatsapp', ready: true },
    ],
  },
  {
    label: 'Apply',
    items: [
      { icon: Layers, label: 'Application Studio', path: '/studio', ready: true },
      { icon: Sparkles, label: 'Auto-Apply', path: '/auto-apply', ready: true },
      { icon: Mail, label: 'Communication Hub', path: '/inbox', ready: true },
    ],
  },
  {
    label: 'Review',
    items: [
      { icon: BarChart2, label: 'Analytics', path: '/analytics', ready: true },
      // `badge: 'unread'` names the source rather than hardcoding a position,
      // so the nav can be reordered without the badge following the wrong row.
      { icon: Bell, label: 'Notifications', path: '/notifications', ready: true, badge: 'unread' },
      { icon: User, label: 'Profile', path: '/profile', ready: true },
    ],
  },
];

/** Flat list, kept exported for anything that needs to enumerate the nav. */
const NAV_ITEMS = NAV_GROUPS.flatMap((g) => g.items);

const AppShell = ({ title, subtitle, actions, children }) => {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [drawerOpen, setDrawerOpen] = useState(false);

  // REQ-15.2 — the unread count, polled so a background job that finishes
  // while the user is on another page still shows up.
  //
  // Sixty seconds, not five: a notification is about work that already
  // finished, so a minute late costs nothing, while a five-second poll from
  // every open tab is a request every five seconds for as long as the app is
  // open. It also refreshes on navigation, which is when someone is most
  // likely to look at it.
  const [unread, setUnread] = useState(0);

  const refreshUnread = useCallback(async () => {
    try {
      const { data } = await api.get('/notifications/unread-count');
      if (data?.success) setUnread(data.unread || 0);
    } catch {
      // A badge must never break the page it sits on, and a failed poll is
      // not worth an error message. The previous count stands.
    }
  }, []);

  useEffect(() => {
    refreshUnread();
    const timer = setInterval(refreshUnread, 60000);
    return () => clearInterval(timer);
  }, [refreshUnread, location.pathname]);

  useEffect(() => setDrawerOpen(false), [location.pathname, location.hash]);

  useEffect(() => {
    if (!drawerOpen) return undefined;
    const onKey = (e) => e.key === 'Escape' && setDrawerOpen(false);
    document.addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = '';
    };
  }, [drawerOpen]);

  const handleLogout = () => {
    logout();
    navigate('/login');
  };

  const displayName = user?.full_name || 'Signed in';
  const displayEmail = user?.email || '';
  const initial = (user?.full_name || user?.email || 'M').trim().charAt(0).toUpperCase();

  const go = (item) => {
    if (!item.ready) return;
    navigate(item.path);
    // A hash link to the page you are already on does not re-fire the router,
    // so nudge the hash listener that WhatsAppLeads is waiting on.
    if (item.path.includes('#') && location.pathname === item.path.split('#')[0]) {
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    }
  };

  const Nav = ({ onNavigate }) => (
    <nav className="flex-1 overflow-y-auto px-3 py-4">
      {NAV_GROUPS.map((group) => (
        <div key={group.label} className="mb-5 last:mb-0">
          <p className="eyebrow px-2.5 pb-1.5">{group.label}</p>
          <ul className="space-y-0.5">
            {group.items.map((item) => {
              const Icon = item.icon;
              const active = location.pathname === item.path;
              return (
                <li key={item.label}>
                  <button
                    onClick={() => {
                      go(item);
                      onNavigate?.();
                    }}
                    disabled={!item.ready}
                    title={item.ready ? undefined : 'Not available yet'}
                    aria-current={active ? 'page' : undefined}
                    className={cn(
                      'group flex w-full items-center gap-2.5 rounded-md px-2.5 py-[7px]',
                      'text-[13px] font-medium transition-colors duration-150',
                      active
                        ? 'bg-accent-soft text-accent'
                        : 'text-ink-2 hover:bg-surface-2 hover:text-ink',
                      !item.ready && 'cursor-not-allowed opacity-45 hover:bg-transparent'
                    )}
                  >
                    <Icon
                      className={cn('size-4 shrink-0', active ? 'text-accent' : 'text-ink-3')}
                      aria-hidden
                    />
                    <span className="flex-1 truncate text-left">{item.label}</span>
                    {item.badge === 'unread' && unread > 0 && (
                      <span className="num grid h-4.5 min-w-4.5 shrink-0 place-items-center rounded-full bg-accent px-1 text-[10px] font-semibold text-[var(--accent-ink)]">
                        {unread > 99 ? '99+' : unread}
                      </span>
                    )}
                    {!item.ready && <Lock className="size-3 shrink-0" aria-hidden />}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </nav>
  );

  const UserCard = () => (
    <div className="border-t border-line p-3">
      <div className="flex items-center gap-2.5 rounded-md px-1.5 py-2">
        <div
          className="num grid size-8 shrink-0 place-items-center rounded-md border border-line bg-surface-2 text-[13px] text-ink"
          aria-hidden
        >
          {initial}
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-[12.5px] font-medium text-ink">{displayName}</p>
          {displayEmail && <p className="truncate text-[11px] text-ink-3">{displayEmail}</p>}
        </div>
      </div>
      <div className="mt-1.5 flex items-center gap-1.5">
        <ThemeToggle className="shrink-0" />
        <button
          onClick={handleLogout}
          className="flex h-8.5 flex-1 items-center justify-center gap-1.5 rounded-md border border-line bg-surface text-[12.5px] font-medium text-ink-2 transition-colors hover:bg-surface-2 hover:text-ink"
        >
          <LogOut className="size-3.5" aria-hidden />
          Log out
        </button>
      </div>
    </div>
  );

  return (
    <div className="flex min-h-screen bg-canvas text-ink">
      {/* ── Sidebar, large screens ──────────────────────────────── */}
      <aside className="sticky top-0 hidden h-screen w-[244px] shrink-0 flex-col border-r border-line bg-surface lg:flex">
        <div className="border-b border-line px-4 py-4">
          <Brand size="sm" />
        </div>
        <Nav />
        <UserCard />
      </aside>

      {/* ── Drawer, small screens ───────────────────────────────── */}
      <AnimatePresence>
        {drawerOpen && (
          <>
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.18 }}
              onClick={() => setDrawerOpen(false)}
              className="fixed inset-0 z-40 bg-black/55 lg:hidden"
              aria-hidden
            />
            <motion.aside
              initial={{ x: -270 }}
              animate={{ x: 0 }}
              exit={{ x: -270 }}
              transition={{ duration: 0.26, ease: [0.22, 1, 0.36, 1] }}
              className="fixed inset-y-0 left-0 z-50 flex w-[262px] flex-col border-r border-line bg-surface lg:hidden"
              role="dialog"
              aria-label="Navigation"
            >
              <div className="flex items-center justify-between border-b border-line px-4 py-3.5">
                <Brand size="sm" />
                <button
                  onClick={() => setDrawerOpen(false)}
                  aria-label="Close navigation"
                  className="grid size-8 place-items-center rounded-md text-ink-2 transition-colors hover:bg-surface-2 hover:text-ink"
                >
                  <X className="size-4" aria-hidden />
                </button>
              </div>
              <Nav onNavigate={() => setDrawerOpen(false)} />
              <UserCard />
            </motion.aside>
          </>
        )}
      </AnimatePresence>

      {/* ── Content ─────────────────────────────────────────────── */}
      <main className="min-w-0 flex-1">
        {/* Pages that render their own heading pass no `title`. Without this
            guard they got an empty 90px-tall bar above their content — a
            stripe of nothing that Studio and the Communication Hub both had
            at the top of the page. */}
        <header
          className={cn(
            'sticky top-0 z-30 border-b border-line bg-canvas/85 backdrop-blur-sm',
            !title && !actions && 'lg:hidden'
          )}
        >
          {/* Below `sm` the title and the page's actions stack, because a
              long title and a button on one 390px row leaves the title two
              words wide. */}
          <div className="flex flex-wrap items-start gap-x-3 gap-y-3 px-4 py-4 sm:flex-nowrap sm:px-7 lg:px-9 lg:py-6">
            <button
              onClick={() => setDrawerOpen(true)}
              aria-label="Open navigation"
              className="mt-0.5 grid size-9 shrink-0 place-items-center rounded-md border border-line bg-surface text-ink-2 transition-colors hover:text-ink lg:hidden"
            >
              <Menu className="size-4" aria-hidden />
            </button>

            <div className="min-w-0 flex-1 basis-[60%] sm:basis-auto">
              <h1 className="font-display truncate text-[23px] leading-tight text-ink sm:text-[27px]">
                {title}
              </h1>
              {subtitle && (
                <p className="mt-1 line-clamp-2 max-w-2xl text-[12.5px] leading-relaxed text-ink-2 sm:text-[13px]">
                  {subtitle}
                </p>
              )}
            </div>

            {actions && (
              <div className="flex w-full shrink-0 flex-wrap items-center gap-2 sm:w-auto sm:justify-end">
                {actions}
              </div>
            )}
          </div>
        </header>

        <div className="px-4 pb-20 pt-6 sm:px-7 lg:px-9 lg:pt-7">{children}</div>
      </main>

      {/* REQ-14.1 — every authenticated page is wrapped in AppShell, so
          mounting Junni here is what makes "every page" true by construction
          rather than by remembering to add it to each new page. */}
      <Junni />
    </div>
  );
};

export default AppShell;
export { NAV_ITEMS, NAV_GROUPS };
