import { createContext, Fragment, useCallback, useContext, useEffect, useId, useRef, useState, type AnchorHTMLAttributes, type ComponentType, type ReactNode } from 'react';

/** Small hand-written controls on host tokens. No native select: the menu is ours and opens on its control. */
export const cx = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');

const ICONS = {
  plus: 'M12 5v14M5 12h14',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  x: 'M6 6l12 12M18 6L6 18',
  chevron: 'M7 10l5 5 5-5',
  hash: 'M5 9h14M5 15h14M10 4L8 20M16 4l-2 16',
  play: 'M8 5.5v13l10.5-6.5z',
  undo: 'M9 14L4 9l5-5M4 9h11a5 5 0 010 10h-3',
  alert: 'M12 8v5M12 16.5v.5M10.3 3.9L2.6 17.4A2 2 0 004.3 20.4h15.4a2 2 0 001.7-3L13.7 3.9a2 2 0 00-3.4 0z',
  dot: 'M12 12h.01',
  user: 'M12 12a4 4 0 100-8 4 4 0 000 8zM4.5 20a7.5 7.5 0 0115 0',
} as const;
export function Icon({ name, className }: { name: keyof typeof ICONS; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={cx('size-4 shrink-0', className)} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <path d={ICONS[name]} />
    </svg>
  );
}

type ButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'outline' | 'ghost' | 'danger'; size?: 'sm' | 'md' };
export function Button({ variant = 'outline', size = 'md', className, ...rest }: ButtonProps) {
  return (
    <button
      type="button"
      {...rest}
      className={cx(
        'inline-flex items-center justify-center gap-1.5 rounded-md font-medium whitespace-nowrap select-none transition-colors',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50',
        size === 'sm' ? 'h-7 px-2.5 text-xs' : 'h-8 px-3 text-sm',
        variant === 'primary' && 'bg-primary text-primary-foreground hover:bg-primary/90',
        variant === 'outline' && 'border border-border bg-background text-foreground hover:bg-accent',
        variant === 'ghost' && 'text-muted-foreground hover:bg-accent hover:text-foreground',
        variant === 'danger' && 'border border-border bg-background text-destructive hover:bg-destructive/10',
        className,
      )}
    />
  );
}

export function TextInput({ invalid, className, ...rest }: React.InputHTMLAttributes<HTMLInputElement> & { invalid?: boolean }) {
  return (
    <input
      {...rest}
      aria-invalid={invalid || undefined}
      className={cx(
        'h-8 w-full min-w-0 rounded-md border bg-background px-2.5 text-sm text-foreground placeholder:text-muted-foreground',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        invalid ? 'border-destructive' : 'border-border',
        className,
      )}
    />
  );
}

export function Field({ label, hint, error, children, wide }: { label: string; hint?: string; error?: string; children: ReactNode; wide?: boolean }) {
  return (
    <label className={cx('flex min-w-0 flex-col gap-1', wide && 'sm:col-span-2')}>
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      {children}
      {error ? <span className="text-xs text-destructive">{error}</span> : hint ? <span className="text-xs text-muted-foreground">{hint}</span> : null}
    </label>
  );
}

/** A popover that belongs to its trigger: it opens under it, a second press closes it, Escape returns focus. */
export function usePopover() {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [open]);
  const close = useCallback(() => { setOpen(false); trigger.current?.focus(); }, []);
  return { open, setOpen, root, trigger, close };
}

/** `group`: options that share one are listed under it as a heading, in the order given. */
export interface Option<T extends string> { value: T; label: string; detail?: string; group?: string }
export function Listbox<T extends string>({ value, options, onChange, label, placeholder = 'Choose…', align = 'start', invalid, disabled }: {
  value: T | ''; options: Option<T>[]; onChange: (value: T) => void; label: string; placeholder?: string; align?: 'start' | 'end'; invalid?: boolean; disabled?: boolean;
}) {
  const pop = usePopover();
  const id = useId();
  const [active, setActive] = useState(0);
  const rows = useRef<(HTMLLIElement | null)[]>([]);
  const current = options.find(o => o.value === value);
  // The active option stays in view as the keyboard moves it, and when the menu opens on the chosen one:
  // only as far as needed, and at once, so no new motion. A pointer moves it only to rows it can see.
  const follow = useRef(false);
  const reveal = (i: number) => rows.current[i]?.scrollIntoView({ block: 'nearest' });
  const move = (to: (a: number) => number) => { follow.current = true; setActive(to); };
  useEffect(() => {
    if (!pop.open) return;
    const chosen = Math.max(0, options.findIndex(o => o.value === value));
    setActive(chosen);
    reveal(chosen);
  }, [pop.open, options, value]);
  useEffect(() => {
    if (follow.current) reveal(active);
    follow.current = false;
  }, [active]);
  const pick = (o: Option<T>) => { onChange(o.value); pop.close(); };
  return (
    <div ref={pop.root} className="relative min-w-0">
      <button
        ref={pop.trigger}
        type="button"
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={pop.open}
        aria-controls={id}
        disabled={disabled}
        onClick={() => pop.setOpen(o => !o)}
        onKeyDown={e => { if (e.key === 'ArrowDown' && !pop.open) { e.preventDefault(); pop.setOpen(true); } }}
        className={cx(
          'flex h-8 w-full items-center justify-between gap-2 rounded-md border bg-background px-2.5 text-left text-sm',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60',
          invalid ? 'border-destructive' : 'border-border',
        )}
      >
        <span className={cx('truncate', !current && 'text-muted-foreground')}>{current?.label ?? placeholder}</span>
        <Icon name="chevron" className="text-muted-foreground" />
      </button>
      {pop.open && !disabled && (
        <ul
          id={id}
          role="listbox"
          tabIndex={-1}
          aria-label={label}
          ref={el => el?.focus()}
          onKeyDown={e => {
            if (e.key === 'ArrowDown') { e.preventDefault(); move(a => Math.min(options.length - 1, a + 1)); }
            if (e.key === 'ArrowUp') { e.preventDefault(); move(a => Math.max(0, a - 1)); }
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); const o = options[active]; if (o) pick(o); }
            if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); pop.close(); }
          }}
          className={cx(
            'absolute top-full z-50 mt-1 max-h-72 min-w-full overflow-auto rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-lg outline-none',
            align === 'end' ? 'right-0' : 'left-0',
          )}
        >
          {options.map((o, i) => (
            <Fragment key={o.value}>
              {o.group && o.group !== options[i - 1]?.group && (
                <li role="presentation" className="px-2 pb-1 pt-2 text-xs font-medium text-muted-foreground first:pt-1">{o.group}</li>
              )}
              <li
                ref={el => { rows.current[i] = el; }}
                role="option"
                aria-selected={o.value === value}
                onPointerEnter={() => { follow.current = false; setActive(i); }}
                // A Listbox sits in a Field's <label>: an uncancelled click would also press the trigger and reopen the menu.
                onClick={e => { e.preventDefault(); pick(o); }}
                className={cx('flex cursor-default items-start gap-2 rounded px-2 py-1.5 text-sm', i === active && 'bg-accent')}
              >
                <Icon name="check" className={cx('mt-0.5', o.value === value ? 'opacity-100' : 'opacity-0')} />
                <span className="min-w-0">
                  <span className="block whitespace-nowrap">{o.label}</span>
                  {o.detail && <span className="block text-xs text-muted-foreground">{o.detail}</span>}
                </span>
              </li>
            </Fragment>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * How a page opens a link outside BB. In BB this is the SDK's UrlLink, which hands the URL to the
 * host; the demo has no host and keeps the plain anchor.
 */
export const LinkContext = createContext<ComponentType<AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }>>(
  props => <a target="_blank" rel="noreferrer" {...props} />,
);
export function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  const A = useContext(LinkContext);
  return <A href={href} className="font-medium text-primary underline-offset-2 hover:underline">{children}</A>;
}

export function Badge({ tone = 'neutral', children, className }: { tone?: 'neutral' | 'good' | 'warn' | 'bad' | 'info'; children: ReactNode; className?: string }) {
  return (
    <span className={cx(
      'inline-flex h-5 items-center gap-1 rounded px-1.5 text-xs font-medium whitespace-nowrap',
      tone === 'neutral' && 'bg-muted text-muted-foreground',
      // Tinted fills carry the tone; text stays on host tokens so it reads in BB's light and dark themes alike.
      tone === 'good' && 'bg-emerald-500/20 text-foreground',
      tone === 'warn' && 'bg-amber-500/25 text-foreground',
      tone === 'bad' && 'bg-destructive/15 text-destructive',
      tone === 'info' && 'bg-primary/10 text-primary',
      className,
    )}>{children}</span>
  );
}

/** A card that saves on its own: the head shows the count of waiting edits and Discard/Save only while there are any. */
export function Card({ title, description, dirty = 0, saving, onSave, onDiscard, children, action }: {
  title: string; description?: string; dirty?: number; saving?: boolean; onSave?: () => void; onDiscard?: () => void; children: ReactNode; action?: ReactNode;
}) {
  return (
    <section className={cx('rounded-lg border bg-card text-card-foreground', dirty ? 'border-amber-500/60' : 'border-border')}>
      <header className="flex min-h-11 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-border px-4 py-2">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold">{title}</h3>
          {description && <p className="text-xs text-muted-foreground">{description}</p>}
        </div>
        <div className="flex items-center gap-2">
          {dirty > 0 && (
            <>
              <span className="flex items-center gap-1.5 text-xs text-muted-foreground"><span className="size-1.5 rounded-full bg-amber-500" />{dirty} not saved</span>
              <Button size="sm" variant="ghost" onClick={onDiscard} disabled={saving}>Discard</Button>
              <Button size="sm" variant="primary" onClick={onSave} disabled={saving}>{saving ? 'Saving…' : 'Save'}</Button>
            </>
          )}
          {!dirty && action}
        </div>
      </header>
      <div className="p-4">{children}</div>
    </section>
  );
}

export function Problems({ problems }: { problems: string[] }) {
  if (!problems.length) return null;
  return (
    <ul role="alert" className="mb-3 space-y-1 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
      {problems.map(p => <li key={p} className="flex gap-2"><Icon name="alert" className="mt-px size-3.5" />{p}</li>)}
    </ul>
  );
}

/** Toasts stay in the page so Undo is one click away; the host toaster is not available to a plain bundle. */
interface Toast { id: number; text: string; undo?: () => void }
const ToastContext = createContext<(text: string, undo?: () => void) => void>(() => {});
export const useToast = () => useContext(ToastContext);
export function ToastHost({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const next = useRef(1);
  const push = useCallback((text: string, undo?: () => void) => {
    const id = next.current++;
    setToasts(t => [...t.slice(-2), { id, text, ...(undo ? { undo } : {}) }]);
    setTimeout(() => setToasts(t => t.filter(x => x.id !== id)), 6000);
  }, []);
  return (
    <ToastContext.Provider value={push}>
      {children}
      <div aria-live="polite" className="pointer-events-none fixed inset-x-0 bottom-4 z-[60] flex flex-col items-center gap-2 px-4">
        {toasts.map(t => (
          <div key={t.id} className="pointer-events-auto flex max-w-md items-center gap-3 rounded-lg border border-border bg-popover px-3 py-2 text-sm text-popover-foreground shadow-lg">
            <span className="min-w-0">{t.text}</span>
            {t.undo && <Button size="sm" variant="ghost" onClick={() => { t.undo!(); setToasts(x => x.filter(y => y.id !== t.id)); }}><Icon name="undo" className="size-3.5" />Undo</Button>}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function ConfirmDialog({ open, title, body, confirm, onConfirm, onCancel }: { open: boolean; title: string; body: ReactNode; confirm: string; onConfirm: () => void; onCancel: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onCancel(); };
    document.addEventListener('keydown', onKey);
    ref.current?.querySelector<HTMLButtonElement>('[data-cancel]')?.focus();
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onCancel]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-[70] flex items-end justify-center bg-black/40 p-4 sm:items-center" onPointerDown={e => { if (e.target === e.currentTarget) onCancel(); }}>
      <div ref={ref} role="alertdialog" aria-modal="true" aria-labelledby="confirm-title" className="w-full max-w-sm rounded-lg border border-border bg-popover p-4 text-popover-foreground shadow-xl">
        <h2 id="confirm-title" className="text-sm font-semibold">{title}</h2>
        <div className="mt-2 text-sm text-muted-foreground">{body}</div>
        <div className="mt-4 flex justify-end gap-2">
          <Button data-cancel onClick={onCancel}>Cancel</Button>
          <Button variant="danger" onClick={onConfirm}>{confirm}</Button>
        </div>
      </div>
    </div>
  );
}

export const pct = (n: number, d: number) => (d ? `${Math.round((100 * n) / d)}%` : '–');
export function when(at: number) {
  const d = new Date(at);
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
