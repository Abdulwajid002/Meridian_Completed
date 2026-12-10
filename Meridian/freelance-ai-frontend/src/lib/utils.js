import { clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';

/**
 * Join class names, with later Tailwind utilities winning over earlier ones.
 *
 * Without twMerge, `cn('px-4', 'px-6')` emits both and the result depends on
 * CSS source order rather than on the call site — which is how a variant
 * prop quietly stops overriding its base style.
 */
export function cn(...inputs) {
  return twMerge(clsx(inputs));
}
