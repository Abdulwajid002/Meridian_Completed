import React from 'react';
import { Moon, Sun } from 'lucide-react';
import { useTheme } from '../context/ThemeContext';
import { cn } from '@/lib/utils';

/**
 * One icon, one job.
 *
 * The old toggle carried the word "Light" or "Dark" beside the icon, which
 * read as a label for the current state rather than as the thing it would
 * switch to — the ambiguity that makes people click it twice. An icon alone
 * with a title attribute has no such reading.
 */
const ThemeToggle = ({ className }) => {
  const { theme, toggleTheme } = useTheme();
  const toDark = theme === 'light';

  const handle = () => {
    // Transitions are enabled only for the moment of the switch, so the
    // whole page changes together instead of every element easing on its
    // own and the switch looking like a slow wipe.
    const root = document.documentElement;
    root.classList.add('theme-switching');
    toggleTheme();
    window.setTimeout(() => root.classList.remove('theme-switching'), 260);
  };

  return (
    <button
      onClick={handle}
      title={toDark ? 'Switch to dark' : 'Switch to light'}
      aria-label={toDark ? 'Switch to dark theme' : 'Switch to light theme'}
      className={cn(
        'grid size-8.5 place-items-center rounded-md border border-line bg-surface text-ink-2',
        'transition-colors duration-150 hover:bg-surface-2 hover:text-ink',
        className
      )}
    >
      {toDark ? <Moon className="size-4" aria-hidden /> : <Sun className="size-4" aria-hidden />}
    </button>
  );
};

export default ThemeToggle;
