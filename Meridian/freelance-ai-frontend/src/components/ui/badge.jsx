import React from 'react';
import { cva } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const badgeVariants = cva(
  'inline-flex items-center gap-1.5 rounded-sm border px-2 py-0.5 text-[11.5px] font-medium leading-5 whitespace-nowrap',
  {
    variants: {
      tone: {
        neutral: 'bg-surface-2 text-ink-2 border-line',
        accent: 'bg-accent-soft text-accent border-accent-line',
        positive: 'bg-positive-soft text-positive border-positive-line',
        caution: 'bg-caution-soft text-caution border-caution-line',
        critical: 'bg-critical-soft text-critical border-critical-line',
        clay: 'bg-clay-soft text-clay border-clay-line',
      },
    },
    defaultVariants: { tone: 'neutral' },
  }
);

export const Badge = ({ className, tone, ...props }) => (
  <span className={cn(badgeVariants({ tone }), className)} {...props} />
);
export { badgeVariants };
