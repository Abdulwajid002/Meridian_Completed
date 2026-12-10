import React from 'react';
import { cn } from '@/lib/utils';

/**
 * The top of every page: an optional eyebrow, a serif title, one line of
 * explanation, and the page's actions on the right.
 *
 * Keeping this in one component is what makes ten pages feel like one
 * product — the alternative is ten slightly different heading sizes.
 */
export const PageHeader = ({ eyebrow, title, description, actions, className }) => (
  <header className={cn('mb-7', className)}>
    <div className="flex flex-wrap items-start justify-between gap-4">
      <div className="min-w-0">
        {eyebrow && <p className="eyebrow mb-2">{eyebrow}</p>}
        <h1 className="font-display text-[30px] sm:text-[34px] text-ink">{title}</h1>
        {description && (
          <p className="mt-2 max-w-2xl text-[13.5px] leading-relaxed text-ink-2">{description}</p>
        )}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </div>
  </header>
);

export const SectionHeading = ({ title, description, actions, className }) => (
  <div className={cn('flex items-end justify-between gap-4 mb-3.5', className)}>
    <div>
      <h2 className="text-[14.5px] font-semibold tracking-[-0.01em] text-ink">{title}</h2>
      {description && <p className="mt-0.5 text-[12px] text-ink-3">{description}</p>}
    </div>
    {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
  </div>
);
