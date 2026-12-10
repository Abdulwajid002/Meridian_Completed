import React from 'react';
import { cn } from '@/lib/utils';

export const Input = React.forwardRef(({ className, invalid = false, ...props }, ref) => (
  <input
    ref={ref}
    aria-invalid={invalid || undefined}
    className={cn(
      'w-full h-10 px-3 bg-surface-inset text-ink text-[13.5px] rounded-md',
      'border border-line placeholder:text-ink-3',
      'transition-colors duration-150 outline-none',
      'focus:border-accent focus:ring-[3px] focus:ring-accent-soft',
      'disabled:opacity-50 disabled:cursor-not-allowed',
      invalid && 'border-critical focus:border-critical focus:ring-critical-soft',
      className
    )}
    {...props}
  />
));
Input.displayName = 'Input';

export const Textarea = React.forwardRef(({ className, invalid = false, ...props }, ref) => (
  <textarea
    ref={ref}
    aria-invalid={invalid || undefined}
    className={cn(
      'w-full px-3 py-2.5 bg-surface-inset text-ink text-[13.5px] rounded-md leading-relaxed',
      'border border-line placeholder:text-ink-3 resize-y',
      'transition-colors duration-150 outline-none',
      'focus:border-accent focus:ring-[3px] focus:ring-accent-soft',
      'disabled:opacity-50 disabled:cursor-not-allowed',
      invalid && 'border-critical focus:border-critical focus:ring-critical-soft',
      className
    )}
    {...props}
  />
));
Textarea.displayName = 'Textarea';

export const Select = React.forwardRef(({ className, children, ...props }, ref) => (
  <div className="relative">
    <select
      ref={ref}
      className={cn(
        'w-full h-10 pl-3 pr-9 bg-surface-inset text-ink text-[13.5px] rounded-md appearance-none',
        'border border-line transition-colors duration-150 outline-none cursor-pointer',
        'focus:border-accent focus:ring-[3px] focus:ring-accent-soft',
        'disabled:opacity-50 disabled:cursor-not-allowed',
        className
      )}
      {...props}
    >
      {children}
    </select>
    <svg
      className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 size-3.5 text-ink-3"
      viewBox="0 0 16 16" fill="none" aria-hidden
    >
      <path d="M4 6l4 4 4-4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  </div>
));
Select.displayName = 'Select';

/**
 * Label, hint and error in one place.
 *
 * Keeping them together is what stops a form drifting: the error sits below
 * the field it belongs to, always in the same position, so a screen reader
 * and a sighted user get the message in the same order.
 */
export const Field = ({ label, hint, error, htmlFor, required, children, className }) => (
  <div className={cn('space-y-1.5', className)}>
    {label && (
      <label htmlFor={htmlFor} className="block text-[12px] font-medium text-ink-2">
        {label}
        {required && <span className="text-critical ml-0.5">*</span>}
      </label>
    )}
    {children}
    {error ? (
      <p className="text-[11.5px] text-critical leading-snug">{error}</p>
    ) : hint ? (
      <p className="text-[11.5px] text-ink-3 leading-snug">{hint}</p>
    ) : null}
  </div>
);
