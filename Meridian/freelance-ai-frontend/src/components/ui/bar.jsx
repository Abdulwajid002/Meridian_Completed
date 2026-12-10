import React from 'react';
import { motion } from 'motion/react';
import { cn } from '@/lib/utils';

/**
 * A horizontal bar for a chart row.
 *
 * It grows from zero on mount, once, over 600ms. That is enough to show
 * which bars are long without the row becoming a performance; repeating the
 * animation on every re-render would make a polling page flicker.
 */
export const Bar = ({ percent, tone = 'accent', className, delay = 0 }) => {
  const TONES = {
    accent: 'bg-accent',
    clay: 'bg-clay',
    positive: 'bg-positive',
    caution: 'bg-caution',
    critical: 'bg-critical',
    muted: 'bg-ink-3',
  };
  return (
    <div className={cn('h-2 w-full overflow-hidden rounded-full bg-surface-2', className)}>
      <motion.div
        className={cn('h-full rounded-full', TONES[tone])}
        initial={{ width: 0 }}
        animate={{ width: `${Math.max(0, Math.min(100, percent))}%` }}
        transition={{ duration: 0.6, delay, ease: [0.22, 1, 0.36, 1] }}
      />
    </div>
  );
};
