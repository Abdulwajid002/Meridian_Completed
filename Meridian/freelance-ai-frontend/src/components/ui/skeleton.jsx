import React from 'react';
import { cn } from '@/lib/utils';

export const Skeleton = ({ className, ...props }) => (
  <div className={cn('skeleton', className)} aria-hidden {...props} />
);

/** A believable stand-in for a list, so the page does not jump when it loads. */
export const SkeletonRows = ({ rows = 4, className }) => (
  <div className={cn('space-y-2.5', className)}>
    {Array.from({ length: rows }).map((_, i) => (
      <div key={i} className="flex items-center gap-3 rounded-lg border border-line bg-surface p-4">
        <Skeleton className="size-9 rounded-md shrink-0" />
        <div className="flex-1 space-y-2">
          <Skeleton className="h-3 w-1/3" />
          <Skeleton className="h-2.5 w-2/3" />
        </div>
        <Skeleton className="h-6 w-12 rounded-sm shrink-0" />
      </div>
    ))}
  </div>
);
