import React from 'react';
import { cn } from '@/lib/utils';
import { Button } from './button';

/**
 * One empty state for the whole product.
 *
 * An empty screen is the first thing most people see, so it has to say what
 * will appear here and what to do to make it appear. A shrug and an icon
 * leaves the person to guess whether the app is broken.
 */
export const EmptyState = ({ icon: Icon, title, description, action, onAction, className }) => (
  <div
    className={cn(
      'flex flex-col items-center justify-center text-center px-6 py-14 rounded-lg',
      'border border-dashed border-line bg-surface-inset',
      className
    )}
  >
    {Icon && (
      <div className="mb-3.5 flex size-10 items-center justify-center rounded-lg bg-surface-2 border border-line">
        <Icon className="size-4.5 text-ink-3" aria-hidden />
      </div>
    )}
    <p className="text-[14px] font-semibold text-ink">{title}</p>
    {description && (
      <p className="mt-1.5 max-w-sm text-[12.5px] leading-relaxed text-ink-2">{description}</p>
    )}
    {action && onAction && (
      <Button variant="secondary" size="sm" className="mt-4" onClick={onAction}>
        {action}
      </Button>
    )}
  </div>
);
