import React from 'react';
import { cn } from '@/lib/utils';

/**
 * A single number with its label.
 *
 * The figure is set in the mono face at tabular widths, so a column of these
 * stays aligned as values change and a number updating in place does not
 * shift everything beside it.
 */
export const Stat = ({ label, value, sub, icon: Icon, tone = 'default', className }) => (
  <div className={cn('rounded-lg border border-line bg-surface px-4 py-3.5', className)}>
    <div className="flex items-center gap-2">
      {Icon && <Icon className="size-3.5 text-ink-3" aria-hidden />}
      <span className="eyebrow">{label}</span>
    </div>
    <div
      className={cn(
        'num mt-2 text-[26px] leading-none',
        tone === 'accent' && 'text-accent',
        tone === 'positive' && 'text-positive',
        tone === 'default' && 'text-ink'
      )}
    >
      {value}
    </div>
    {sub && <p className="mt-1.5 text-[11.5px] text-ink-3 leading-snug">{sub}</p>}
  </div>
);
