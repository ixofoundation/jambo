import { useEffect, useId, useRef, type KeyboardEvent, type ReactNode } from 'react';

type ChoiceDialogProps = {
  title: string;
  /** The explanation under the title (one paragraph: inline content only). */
  children: ReactNode;
  primaryLabel: string;
  onPrimary: () => void;
  secondaryLabel: string;
  onSecondary: () => void;
  /** Both buttons are disabled while the chosen action is under way. */
  busy?: boolean;
  /** What Escape does; without it, Escape does nothing (a choice the person has to make). */
  onEscape?: () => void;
};

/**
 * The centred card with a title, a short explanation and two choices, over a
 * dimmed page: the Yoma "Not the right account" and "Welcome from Yoma"
 * dialogs, so both look exactly alike. Accessible as a modal dialog: named by
 * its title and described by its text, the primary button takes focus when it
 * opens, Tab stays inside it, and Escape runs `onEscape` when one is given.
 */
export default function ChoiceDialog({
  title,
  children,
  primaryLabel,
  onPrimary,
  secondaryLabel,
  onSecondary,
  busy = false,
  onEscape,
}: ChoiceDialogProps) {
  const id = useId();
  const titleId = `${id}-title`;
  const bodyId = `${id}-body`;
  const dialogRef = useRef<HTMLDivElement>(null);
  const primaryRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    primaryRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!onEscape) return;
    const onKeyDown = (event: { key: string }) => {
      if (event.key === 'Escape') onEscape();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onEscape]);

  // Keep Tab on the dialog's own buttons while it is open.
  function trapTab(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'Tab' || !dialogRef.current) return;
    const buttons = Array.from(dialogRef.current.querySelectorAll<HTMLButtonElement>('button:not([disabled])'));
    if (buttons.length === 0) return;
    const first = buttons[0];
    const last = buttons[buttons.length - 1];
    const active = document.activeElement;
    if (event.shiftKey && (active === first || !dialogRef.current.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || !dialogRef.current.contains(active))) {
      event.preventDefault();
      first.focus();
    }
  }

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 2200,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: 'rgba(30, 22, 38, 0.44)',
        backdropFilter: 'blur(4px)',
      }}
    >
      <div
        ref={dialogRef}
        role='dialog'
        aria-modal='true'
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        onKeyDown={trapTab}
        style={{
          backgroundColor: 'var(--surface, #fff)',
          borderRadius: 26,
          padding: '32px 28px',
          maxWidth: 360,
          width: '90%',
          textAlign: 'center',
          display: 'flex',
          flexDirection: 'column',
          gap: 16,
          boxShadow: 'var(--shadow-card)',
        }}
      >
        <h2
          id={titleId}
          style={{
            color: 'var(--text-primary)',
            fontFamily: 'var(--font-display)',
            fontSize: 21,
            fontWeight: 700,
            letterSpacing: '-0.01em',
            margin: 0,
          }}
        >
          {title}
        </h2>
        <p id={bodyId} style={{ color: 'var(--text-secondary)', fontSize: 14, margin: 0, lineHeight: 1.5 }}>
          {children}
        </p>
        <button
          ref={primaryRef}
          type='button'
          onClick={onPrimary}
          disabled={busy}
          style={{
            padding: '15px 24px',
            borderRadius: 999,
            border: 'none',
            backgroundColor: 'var(--green-primary)',
            boxShadow: 'var(--shadow-btn)',
            color: '#fff',
            cursor: 'pointer',
            fontSize: 16,
            fontWeight: 700,
            opacity: busy ? 0.45 : 1,
          }}
        >
          {primaryLabel}
        </button>
        <button
          type='button'
          onClick={onSecondary}
          disabled={busy}
          style={{
            padding: '12px 20px',
            borderRadius: 999,
            border: 'none',
            boxShadow: 'inset 0 0 0 1.5px var(--border-color)',
            background: 'none',
            color: 'var(--text-primary)',
            cursor: 'pointer',
            fontSize: 15,
            fontWeight: 700,
          }}
        >
          {secondaryLabel}
        </button>
      </div>
    </div>
  );
}
