import React from 'react';
import { cn } from '@/lib/utils';
import { MeridianMark } from './logo';

/**
 * The wordmark: the M, then the name set in the serif.
 *
 * The mark is drawn, not an image file — see logo.jsx for why. It takes its
 * colour from the accent tokens, so it follows the light/dark switch with
 * the rest of the interface instead of staying the blue it was drawn in.
 */
export const Brand = ({ size = 'md', showTagline = false, className }) => {
  const dims = {
    sm: { mark: 'size-6', name: 'text-[15px]' },
    md: { mark: 'size-7.5', name: 'text-[19px]' },
    lg: { mark: 'size-9', name: 'text-[23px]' },
  }[size];

  return (
    <div className={cn('flex items-center gap-2.5', className)}>
      <MeridianMark className={cn('shrink-0', dims.mark)} />
      <div className="leading-none">
        <div className={cn('font-display text-ink', dims.name)}>Meridian</div>
        {showTagline && <div className="eyebrow mt-1">Career workspace</div>}
      </div>
    </div>
  );
};
