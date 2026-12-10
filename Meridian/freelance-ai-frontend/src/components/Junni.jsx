import React, { useState, useRef, useEffect } from 'react';
import { motion } from 'motion/react';
import api, { apiErrorMessage } from '../services/api';
import { Bot, Send, X, AlertTriangle, Trash2 } from 'lucide-react';
import { JunniMark } from './logo';

/**
 * Junni — SRS 4.14 (REQ-14.1 … REQ-14.5).
 *
 * ── WHY THE HISTORY LIVES HERE AND NOWHERE ELSE ─────────────────────────
 *
 * SRS 4.14.2 step 3: "The chat history is kept for the session." It is held
 * in this component's state, sent with each question (REQ-14.4), and gone
 * when the tab closes. There is no table for it in SRS 6.1 and no reason to
 * invent one — a user asking "am I underqualified for this?" has not asked
 * for that question to be stored on a server.
 *
 * ── WHY MARKDOWN IS RENDERED BY HAND ────────────────────────────────────
 *
 * REQ-14.5 asks for Markdown formatting. A full Markdown library would be a
 * new dependency and, more to the point, a new way to inject HTML into the
 * page from model output. This renders exactly four things — bold, inline
 * code, bullet lines, numbered lines — by building React elements, never by
 * setting innerHTML. Anything else the model emits is displayed as the plain
 * text it is.
 */

const MAX_HISTORY = 10; // REQ-14.4

/** Bold and inline code inside one line, as React nodes. No innerHTML. */
function renderInline(text, keyPrefix) {
  const nodes = [];
  // Split on **bold** and `code`, keeping the delimiters.
  const parts = String(text).split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  parts.forEach((part, i) => {
    if (!part) return;
    const key = `${keyPrefix}-${i}`;
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      nodes.push(
        <strong key={key} style={{ color: 'var(--text-primary)', fontWeight: 700 }}>
          {part.slice(2, -2)}
        </strong>
      );
    } else if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      nodes.push(
        <code
          key={key}
          style={{
            backgroundColor: 'var(--bg-elevated)',
            padding: '1px 5px',
            borderRadius: '4px',
            fontSize: '0.92em',
          }}
        >
          {part.slice(1, -1)}
        </code>
      );
    } else {
      nodes.push(<React.Fragment key={key}>{part}</React.Fragment>);
    }
  });
  return nodes;
}

function Markdown({ text }) {
  const lines = String(text || '').split('\n');
  return (
    <>
      {lines.map((line, i) => {
        const trimmed = line.trim();
        if (trimmed === '') return <div key={i} style={{ height: '7px' }} />;

        const bullet = trimmed.match(/^[-*•]\s+(.*)$/);
        if (bullet) {
          return (
            <div key={i} style={{ display: 'flex', gap: '8px', marginBottom: '3px' }}>
              <span style={{ color: 'var(--accent-primary)', flexShrink: 0 }}>•</span>
              <span>{renderInline(bullet[1], i)}</span>
            </div>
          );
        }

        const numbered = trimmed.match(/^(\d+)[.)]\s+(.*)$/);
        if (numbered) {
          return (
            <div key={i} style={{ display: 'flex', gap: '8px', marginBottom: '3px' }}>
              <span style={{ color: 'var(--accent-primary)', flexShrink: 0, fontWeight: 700 }}>
                {numbered[1]}.
              </span>
              <span>{renderInline(numbered[2], i)}</span>
            </div>
          );
        }

        return (
          <div key={i} style={{ marginBottom: '3px' }}>
            {renderInline(trimmed, i)}
          </div>
        );
      })}
    </>
  );
}

const SUGGESTIONS = [
  'What skills am I missing most often?',
  'Which job am I the best fit for?',
  'What is on my profile right now?',
  'What have I applied to?',
];

const Junni = () => {
  const [open, setOpen] = useState(false);
  const [turns, setTurns] = useState([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const endRef = useRef(null);
  const inputRef = useRef(null);

  useEffect(() => {
    if (open) {
      endRef.current?.scrollIntoView({ behavior: 'smooth' });
      inputRef.current?.focus();
    }
  }, [turns, open]);

  const send = async (question) => {
    const text = (question ?? input).trim();
    if (!text || busy) return;

    setInput('');
    setError('');
    const withQuestion = [...turns, { role: 'user', content: text }];
    setTurns(withQuestion);
    setBusy(true);

    try {
      const { data } = await api.post(
        '/junni/ask',
        {
          question: text,
          // REQ-14.4 — the last ten turns BEFORE this question. Sending the
          // question itself inside history as well would show the model the
          // same text twice and waste context.
          history: turns.slice(-MAX_HISTORY),
        },
        { timeout: 130000 }
      );
      setTurns([
        ...withQuestion,
        { role: 'assistant', content: data.reply, meta: data.context_used, isMock: data.is_mock },
      ]);
    } catch (err) {
      // SRS 4.14.2 exception flow — the error goes IN the chat, and the
      // question stays visible so the user can retry without retyping.
      setError(apiErrorMessage(err, 'Junni could not answer right now.'));
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <button
        onClick={() => setOpen(true)}
        title="Ask Junni about your own data"
        aria-label="Open Junni"
        className="group fixed bottom-5 right-5 z-[900] flex h-12 items-center gap-2.5 rounded-full border border-line bg-surface pl-2.5 pr-4 text-[13px] font-medium text-ink shadow-[var(--shadow-lg)] transition-colors hover:border-accent-line hover:bg-surface-2 sm:bottom-7 sm:right-7"
      >
        {/* The mark breathes rather than blinks.
            A hard on/off flash is the one animation that pulls the eye away
            from whatever the person is actually reading, and it never stops
            doing it. A 2.6s glow is noticeable at the edge of vision and
            ignorable once seen — and `prefers-reduced-motion` switches it
            off entirely, in index.css. */}
        <span className="relative grid size-8 shrink-0 place-items-center">
          <span className="junni-halo absolute inset-0 rounded-full bg-accent" aria-hidden />
          <JunniMark className="relative size-7" />
        </span>
        <span className="pr-0.5">Ask Junni</span>
      </button>
    );
  }

  return (
    <motion.div
      initial={{ opacity: 0, y: 12, scale: 0.985 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
      role="dialog"
      aria-label="Junni"
      className="fixed inset-x-3 bottom-3 z-[900] flex flex-col overflow-hidden rounded-xl border border-line bg-surface shadow-[var(--shadow-lg)] sm:inset-x-auto sm:right-7 sm:bottom-7 sm:w-[384px] h-[min(560px,calc(100dvh-2rem))]">
      {/* Header */}
      <div className="flex items-center gap-2.5 border-b border-line bg-surface-2 px-4 py-3">
        <JunniMark className="size-7 shrink-0" />
        <div className="min-w-0 flex-1">
          <p className="text-[13px] font-semibold leading-tight text-ink">Junni</p>
          <p className="text-[10.5px] leading-tight text-ink-3">Answers only from your own saved data</p>
        </div>
        {turns.length > 0 && (
          <button
            onClick={() => {
              setTurns([]);
              setError('');
            }}
            title="Clear this conversation"
            className={iconButton}
          >
            <Trash2 className="size-3.5" aria-hidden />
          </button>
        )}
        <button onClick={() => setOpen(false)} title="Close" className={iconButton}>
          <X className="size-4" aria-hidden />
        </button>
      </div>

      {/* Messages */}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        {turns.length === 0 && (
          <div>
            <p className="mb-3.5 text-[12.5px] leading-relaxed text-ink-2">
              Ask me about your profile, resume, matches, or saved applications. I only read what is
              actually stored for you — if something is missing, I will say so rather than guess.
            </p>
            <div className="flex flex-col gap-1.5">
              {SUGGESTIONS.map((s) => (
                <button
                  key={s}
                  onClick={() => send(s)}
                  className="rounded-md border border-line bg-surface-inset px-3 py-2 text-left text-[12px] text-ink-2 transition-colors hover:border-line-strong hover:text-ink"
                >
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}

        {turns.map((t, i) => (
          <div
            key={i}
            style={{
              display: 'flex',
              justifyContent: t.role === 'user' ? 'flex-end' : 'flex-start',
              marginBottom: '11px',
            }}
          >
            <div
              style={{
                maxWidth: '86%',
                padding: '10px 13px',
                borderRadius: t.role === 'user' ? '13px 13px 3px 13px' : '13px 13px 13px 3px',
                backgroundColor: t.role === 'user' ? 'var(--accent-primary)' : 'var(--bg-input)',
                color: t.role === 'user' ? '#FFFFFF' : 'var(--text-secondary)',
                border: t.role === 'user' ? 'none' : '1px solid var(--border-color)',
                fontSize: '12.8px',
                lineHeight: 1.6,
                wordBreak: 'break-word',
              }}
            >
              {t.role === 'user' ? t.content : <Markdown text={t.content} />}
              {t.isMock && (
                <div className="mt-2 border-t border-line pt-1.5 text-[10.5px] text-caution">
                  Demo answer — no OpenRouter key is configured, so this is not a real reply.
                </div>
              )}
            </div>
          </div>
        ))}

        {busy && (
          <div className="flex items-center gap-2 px-0.5 py-1.5">
            <span className="pulse-dot" />
            <span className="text-[12px] text-ink-3">Junni is thinking…</span>
          </div>
        )}

        {error && (
          <div className="flex items-start gap-2.5 rounded-md border border-critical-line bg-critical-soft px-3 py-2.5 text-[12px] leading-relaxed text-ink">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-critical" aria-hidden />
            <span>{error}</span>
          </div>
        )}

        <div ref={endRef} />
      </div>

      {/* Composer */}
      <div className="flex gap-2 border-t border-line bg-surface p-3">
        <input
          ref={inputRef}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              send();
            }
          }}
          placeholder="Ask about your own data…"
          maxLength={1500}
          disabled={busy}
          className="h-9.5 flex-1 rounded-md border border-line bg-surface-inset px-3 text-[12.8px] text-ink outline-none transition-colors placeholder:text-ink-3 focus:border-accent focus:ring-[3px] focus:ring-accent-soft disabled:opacity-50"
        />
        <button
          onClick={() => send()}
          disabled={busy || !input.trim()}
          className="grid h-9.5 w-9.5 shrink-0 place-items-center rounded-md bg-accent text-[var(--accent-ink)] transition-colors hover:bg-accent-hover disabled:opacity-40 disabled:cursor-not-allowed"
          aria-label="Send"
        >
          <Send className="size-4" aria-hidden />
        </button>
      </div>
    </motion.div>
  );
};

/** Shared by the clear and close controls in the panel header. */
const iconButton = 'grid size-7 place-items-center rounded-md text-ink-3 transition-colors hover:bg-surface-3 hover:text-ink';

export default Junni;
