import React from 'react';
import { cn } from '@/lib/utils';

/**
 * A flat surface with a hairline border. No blur, no gradient, no lift on
 * hover unless the whole card is a link — a card that moves when the pointer
 * passes over it implies it can be clicked, and most cards cannot.
 */
export const Card = React.forwardRef(({ className, interactive = false, ...props }, ref) => (
  <div
    ref={ref}
    className={cn(
      'bg-surface border border-line rounded-lg',
      interactive &&
        'cursor-pointer transition-colors duration-150 hover:border-line-strong hover:bg-surface-2',
      className
    )}
    {...props}
  />
));
Card.displayName = 'Card';

export const CardHeader = ({ className, ...props }) => (
  <div className={cn('flex items-start justify-between gap-4 px-5 pt-4.5 pb-3', className)} {...props} />
);

export const CardTitle = ({ className, as: As = 'h2', ...props }) => (
  <As className={cn('text-[14px] font-semibold tracking-[-0.01em] text-ink', className)} {...props} />
);

export const CardDescription = ({ className, ...props }) => (
  <p className={cn('text-[12.5px] leading-relaxed text-ink-2 mt-1', className)} {...props} />
);

export const CardContent = ({ className, ...props }) => (
  <div className={cn('px-5 pb-5', className)} {...props} />
);

export const CardFooter = ({ className, ...props }) => (
  <div className={cn('flex items-center gap-2 px-5 py-3.5 border-t border-line', className)} {...props} />
);
