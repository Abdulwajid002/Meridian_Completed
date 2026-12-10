import React from 'react';
import { AlertTriangle, CheckCircle2, Info, XCircle } from 'lucide-react';
import { cva } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const ICONS = { info: Info, success: CheckCircle2, warning: AlertTriangle, error: XCircle };

const alertVariants = cva('flex gap-3 rounded-md border px-3.5 py-3 text-[12.5px] leading-relaxed', {
  variants: {
    tone: {
      info: 'bg-surface-2 border-line text-ink-2',
      success: 'bg-positive-soft border-positive-line text-ink',
      warning: 'bg-caution-soft border-caution-line text-ink',
      error: 'bg-critical-soft border-critical-line text-ink',
    },
  },
  defaultVariants: { tone: 'info' },
});

const ICON_TONE = {
  info: 'text-ink-3',
  success: 'text-positive',
  warning: 'text-caution',
  error: 'text-critical',
};

export const Alert = ({ tone = 'info', title, children, onDismiss, className, ...props }) => {
  const Icon = ICONS[tone];
  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      className={cn(alertVariants({ tone }), className)}
      {...props}
    >
      <Icon className={cn('size-4 shrink-0 mt-0.5', ICON_TONE[tone])} aria-hidden />
      <div className="min-w-0 flex-1">
        {title && <p className="font-semibold text-ink mb-0.5">{title}</p>}
        {children}
      </div>
      {onDismiss && (
        <button
          onClick={onDismiss}
          aria-label="Dismiss"
          className="shrink-0 text-ink-3 hover:text-ink transition-colors -mt-0.5 -mr-1 p-1"
        >
          <XCircle className="size-3.5" aria-hidden />
        </button>
      )}
    </div>
  );
};
