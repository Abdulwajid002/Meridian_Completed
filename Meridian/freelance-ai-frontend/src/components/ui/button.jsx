import React from 'react';
import { Slot } from '@radix-ui/react-slot';
import { cva } from 'class-variance-authority';
import { Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';

/**
 * The only button in the product.
 *
 * Every variant here is a real role, not a colour swatch: `primary` is the
 * one action a screen is for, `secondary` is everything else, `ghost` is for
 * icon rows and toolbars, `danger` is for destruction. If a new colour is
 * needed, the question is usually whether the screen has too many actions.
 */
const buttonVariants = cva(
  'inline-flex items-center justify-center gap-2 whitespace-nowrap font-medium ' +
    'transition-colors duration-150 ease-[cubic-bezier(.22,1,.36,1)] ' +
    'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ' +
    'disabled:opacity-45 disabled:cursor-not-allowed select-none',
  {
    variants: {
      variant: {
        primary: 'bg-accent text-[var(--accent-ink)] hover:bg-accent-hover border border-transparent',
        secondary: 'bg-surface text-ink border border-line hover:bg-surface-2 hover:border-line-strong',
        ghost: 'bg-transparent text-ink-2 hover:text-ink hover:bg-surface-2 border border-transparent',
        outline: 'bg-transparent text-ink border border-line-strong hover:bg-surface-2',
        danger: 'bg-critical-soft text-critical border border-critical-line hover:bg-critical hover:text-white',
        link: 'bg-transparent text-accent hover:underline underline-offset-4 p-0 h-auto border-0',
      },
      size: {
        sm: 'h-8 px-3 text-[12.5px] rounded-md',
        md: 'h-9.5 px-4 text-[13.5px] rounded-md',
        lg: 'h-11 px-5 text-[14.5px] rounded-lg',
        icon: 'h-9 w-9 rounded-md',
        'icon-sm': 'h-7.5 w-7.5 rounded-sm',
      },
    },
    defaultVariants: { variant: 'secondary', size: 'md' },
  }
);

export const Button = React.forwardRef(
  ({ className, variant, size, asChild = false, loading = false, children, disabled, ...props }, ref) => {
    const Comp = asChild ? Slot : 'button';
    return (
      <Comp
        ref={ref}
        className={cn(buttonVariants({ variant, size }), className)}
        disabled={disabled || loading}
        {...props}
      >
        {loading ? (
          <>
            <Loader2 className="size-3.5 animate-spin" aria-hidden />
            {children}
          </>
        ) : (
          children
        )}
      </Comp>
    );
  }
);
Button.displayName = 'Button';
export { buttonVariants };
