import { type ReactNode, useState } from 'react';

import { usePush } from '@hooks/usePush';
import Pushers from './Pushers';
import styles from './Pwa.module.scss';

const chip = {
  borderRadius: '8px',
  border: 'none',
  background: 'var(--surface-2)',
  padding: '7px 12px',
  cursor: 'pointer',
  color: 'var(--text-primary)',
  boxShadow: 'var(--shadow-soft)',
  font: 'inherit',
  fontSize: '13px',
  fontWeight: 500,
} as const;

/**
 * Settings: support messages on this phone, on or off, and the list of
 * everywhere this ixo account's notifications go. Renders nothing where push
 * can't work (no VAPID key, iPhone Safari tab, no service worker).
 * `wrap` puts the content in the Settings screen's own group card.
 */
export default function PushSettings({ wrap }: { wrap: (children: ReactNode) => ReactNode }) {
  const { state, busy, failed, pushers, ownKey, removing, turnOn, turnOff, remove } = usePush();
  const [listing, setListing] = useState(false);
  if (state === null || state === 'unsupported') return null;

  return (
    <>
      {wrap(
        <div style={{ padding: '6px 4px' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
            <span style={{ fontSize: 15, fontWeight: 600, color: 'var(--text-primary)' }}>Support messages</span>
            {state === 'blocked' ? (
              <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>Blocked</span>
            ) : state === 'on' ? (
              <button type='button' style={chip} disabled={busy} onClick={() => void turnOff()}>
                {busy ? 'Turning off…' : 'Turn off'}
              </button>
            ) : (
              <button type='button' style={chip} disabled={busy} onClick={() => void turnOn('settings')}>
                {busy ? 'Turning on…' : 'Turn on'}
              </button>
            )}
          </div>
          <p className='muted' style={{ fontSize: 13, margin: '8px 0 0', lineHeight: 1.5 }}>
            {state === 'blocked'
              ? 'Notifications are blocked for yoma in this browser. Allow them in the browser’s site settings, then come back.'
              : state === 'on'
              ? 'You’ll get a notification on this phone when support messages you.'
              : 'Get a notification on this phone when support messages you, even when yoma is closed.'}
          </p>
          {failed && (
            <p role='alert' className={styles.pushError} style={{ marginTop: 8 }}>
              That didn&apos;t work. Check your connection and try again.
            </p>
          )}
          {pushers.length > 0 && (
            <>
              <button
                type='button'
                className={styles.pushersToggle}
                aria-expanded={listing}
                onClick={() => setListing((v) => !v)}
              >
                {listing ? 'Hide where notifications go' : `Where notifications go (${pushers.length})`}
              </button>
              {listing && <Pushers pushers={pushers} ownKey={ownKey} removing={removing} onRemove={remove} />}
            </>
          )}
        </div>,
      )}
    </>
  );
}
