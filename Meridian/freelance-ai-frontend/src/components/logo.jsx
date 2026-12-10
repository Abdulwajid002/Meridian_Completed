import React, { useId } from 'react';
import { cn } from '@/lib/utils';

/**
 * The two marks, drawn as SVG.
 *
 * ── WHY THESE ARE NOT THE SUPPLIED IMAGE FILES ──────────────────────────
 *
 * The originals arrived as raster JPEGs in blue, on a blue tile. Shipping
 * them as-is would have meant three problems that no amount of CSS fixes:
 * the colour is baked into the pixels, so the mark could not follow the
 * evergreen palette or the light theme; a 1248px JPEG costs ~150 KB to
 * render a 28px sidebar logo; and the artwork softens the moment it is
 * scaled, which is exactly what a favicon and a retina display both do.
 *
 * Redrawn as geometry, each mark is about 1 KB, stays crisp at any size,
 * and takes its colour from `--accent` and `--accent-bright` — so switching
 * to the light theme recolours the logo along with everything else.
 *
 * ── WHY THE GRADIENT IDS ARE GENERATED ──────────────────────────────────
 *
 * `useId` rather than a fixed string. An SVG gradient is referenced by a
 * document-wide id, so two copies of the same mark on one page — the
 * sidebar and the drawer, both mounted at once on a tablet — would define
 * the same id twice and the second instance would quietly inherit the
 * first one's fill.
 */

/** A four-pointed sparkle: a diamond with concave sides. */
function sparkle(cx, cy, r) {
  const k = r * 0.26; // how far the control points sit from the centre
  return (
    `M${cx} ${cy - r}` +
    `C${cx} ${cy - k} ${cx + k} ${cy} ${cx + r} ${cy}` +
    `C${cx + k} ${cy} ${cx} ${cy + k} ${cx} ${cy + r}` +
    `C${cx} ${cy + k} ${cx - k} ${cy} ${cx - r} ${cy}` +
    `C${cx - k} ${cy} ${cx} ${cy - k} ${cx} ${cy - r}Z`
  );
}

/**
 * Meridian — an M built from two folded ribbons, with a dart leaving the
 * top-right corner. The two halves carry slightly different stops, which is
 * what gives the fold its edge without needing a drop shadow.
 */
export const MeridianMark = ({ className, title }) => {
  const id = useId().replace(/:/g, '');
  return (
    <svg
      viewBox="0 0 48 48"
      className={cn('block', className)}
      role={title ? 'img' : 'presentation'}
      aria-label={title}
      aria-hidden={title ? undefined : true}
    >
      <defs>
        <linearGradient id={`${id}-a`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="var(--accent-bright)" />
          <stop offset="100%" stopColor="var(--accent)" />
        </linearGradient>
        <linearGradient id={`${id}-b`} x1="1" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="var(--accent-bright)" />
          <stop offset="100%" stopColor="var(--accent)" />
        </linearGradient>
      </defs>

      {/* left ribbon */}
      <path
        d="M6 42V15.2a2.4 2.4 0 0 1 4.3-1.5L24 30.6v10.2L15.2 30.3V42Z"
        fill={`url(#${id}-a)`}
      />
      {/* right ribbon, a shade apart so the centre reads as a fold */}
      <path
        d="M42 42V15.2a2.4 2.4 0 0 0-4.3-1.5L24 30.6v10.2l8.8-10.5V42Z"
        fill={`url(#${id}-b)`}
        opacity="0.86"
      />
      {/* the dart */}
      <path
        d="M45.6 2.4 32.9 7.9l5.4 2.8 2.7 5.5Z"
        fill="var(--accent-bright)"
      />
    </svg>
  );
};

/**
 * Junni — a rounded J with two sparkles at its shoulder.
 *
 * Drawn as a stroke rather than a filled outline so the terminal and the
 * hook share one weight: an outline path would need the curve's inner and
 * outer edges kept parallel by hand, and they drift the moment the radius
 * changes.
 */
export const JunniMark = ({ className, title }) => {
  const id = useId().replace(/:/g, '');
  return (
    <svg
      viewBox="0 0 48 48"
      className={cn('block', className)}
      role={title ? 'img' : 'presentation'}
      aria-label={title}
      aria-hidden={title ? undefined : true}
    >
      <defs>
        <linearGradient id={`${id}-j`} x1="0.8" y1="0" x2="0.2" y2="1">
          <stop offset="0%" stopColor="var(--accent-bright)" />
          <stop offset="100%" stopColor="var(--accent)" />
        </linearGradient>
      </defs>

      <path
        d="M33 8v18.5A11.5 11.5 0 0 1 10 26.5"
        fill="none"
        stroke={`url(#${id}-j)`}
        strokeWidth="9"
        strokeLinecap="round"
      />
      <path d={sparkle(16.5, 13, 6.2)} fill="var(--accent-bright)" />
      <path d={sparkle(7.8, 17.4, 3.4)} fill="var(--accent)" />
    </svg>
  );
};

/**
 * The mark inside its tile — for the favicon-sized contexts where the logo
 * needs its own ground rather than sitting directly on the page.
 */
export const MeridianTile = ({ className }) => (
  <div
    className={cn(
      'grid place-items-center rounded-lg border border-accent-line bg-accent-soft',
      className
    )}
    aria-hidden
  >
    <MeridianMark className="size-[62%]" />
  </div>
);
