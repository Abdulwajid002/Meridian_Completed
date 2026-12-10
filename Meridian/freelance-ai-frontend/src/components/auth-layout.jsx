import React from 'react';
import { motion } from 'motion/react';
import { Brand } from './brand';
import ThemeToggle from './ThemeToggle';

/**
 * The frame behind Sign in, Create account and Reset password.
 *
 * ── WHY THE CARD IS CENTRED, NOT IN A COLUMN ────────────────────────────
 *
 * This was a split screen: the pitch on the left, the form pinned to a
 * right-hand column. It reads as a marketing page with a form attached to
 * the side. Signing in is a single, small act, and the thing a person came
 * to do should be in the middle of the window where their eye already is —
 * not in a corner they have to look for.
 *
 * So the card sits in the centre, lifted off the page by a real shadow and
 * a hairline ring, with the pitch reduced to three short lines underneath
 * where it informs a first-time visitor without standing in a returning
 * one's way.
 *
 * ── WHAT THE LEFT PANEL USED TO SAY ─────────────────────────────────────
 *
 * It carried a panel headed "Enterprise Grade Security" listing the cipher,
 * the auth scheme and a claim of immunity to SQL injection, plus a row of
 * library name-drops.
 *
 * All of it is gone, for two separate reasons. The security panel was a
 * liability: publishing your cipher and auth scheme on the one page
 * reachable without logging in tells an attacker where to start, and "SQL
 * injection immune" is a claim no honest product makes about itself. The
 * library names were a different mistake — they describe how the thing is
 * built to someone who only wants to know what it does for them.
 */

const STEPS = [
  { n: '01', title: 'Match', body: 'Your resume, scored against live listings.' },
  { n: '02', title: 'Write', body: 'A letter drafted from your own experience.' },
  { n: '03', title: 'Send', body: 'Sent from your inbox, replies tracked back.' },
];

export const AuthLayout = ({ title, subtitle, children, footer }) => (
  <div className="relative flex min-h-screen flex-col items-center justify-center overflow-hidden bg-canvas px-4 py-10 text-ink sm:px-6">
    <div className="pointer-events-none absolute inset-0 grid-field opacity-70" aria-hidden />

    <div className="absolute right-4 top-4 z-20 sm:right-6 sm:top-6">
      <ThemeToggle />
    </div>

    <motion.div
      initial={{ opacity: 0, y: 16 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.5, ease: [0.22, 1, 0.36, 1] }}
      className="relative z-10 w-full max-w-[420px]"
    >
      <div className="mb-7 flex justify-center">
        <Brand size="lg" />
      </div>

      {/* The card. `card-aura` is a slow breathing ring behind it — 4.2s, so
          it reads as the page being alive rather than as something asking to
          be clicked. It is a sibling rather than a box-shadow on the card so
          it can animate opacity alone, which the compositor handles without
          repainting the card's contents. */}
      <div className="relative">
        <span className="card-aura rounded-xl" aria-hidden />
        <div className="relative rounded-xl border border-line bg-surface px-6 py-7 shadow-[var(--shadow-lg)] sm:px-8 sm:py-8">
          <h1 className="font-display text-center text-[28px] leading-tight text-ink">{title}</h1>
          {subtitle && (
            <p className="mx-auto mt-2 max-w-[310px] text-center text-[13px] leading-relaxed text-ink-2">
              {subtitle}
            </p>
          )}

          <div className="mt-7">{children}</div>

          {footer && (
            <div className="mt-7 border-t border-line pt-5 text-center">{footer}</div>
          )}
        </div>
      </div>

      {/* The pitch, after the form rather than before it. A returning user
          never has to read past it; a first-time visitor still meets it. */}
      <motion.ul
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={{ duration: 0.5, delay: 0.25 }}
        className="mt-8 grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-3"
      >
        {STEPS.map((step) => (
          <li key={step.n} className="flex gap-2.5 sm:flex-col sm:gap-1">
            <span className="num shrink-0 text-[11px] text-accent">{step.n}</span>
            <div className="min-w-0">
              <p className="text-[12.5px] font-semibold text-ink">{step.title}</p>
              <p className="mt-0.5 text-[11.5px] leading-snug text-ink-3">{step.body}</p>
            </div>
          </li>
        ))}
      </motion.ul>
    </motion.div>
  </div>
);
