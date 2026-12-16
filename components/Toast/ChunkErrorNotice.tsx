import { useEffect, useState } from 'react';

import { dismissChunkNotice, hasTypedInput, subscribeChunkNotice } from 'lib/chunkRecovery';

/**
 * Shown when part of the app could not be downloaded and the page did not
 * reload by itself (lib/chunkRecovery): offline, during signing or a submit,
 * with something typed on the page, or after one reload for this build.
 * Nothing reloads until the person presses the button.
 */
export default function ChunkErrorNotice() {
  const [visible, setVisible] = useState(false);
  const [typed, setTyped] = useState(false);

  useEffect(
    () =>
      subscribeChunkNotice((next) => {
        setVisible(next);
        if (next) setTyped(hasTypedInput());
      }),
    [],
  );

  if (!visible) return null;

  return (
    <div
      role='alert'
      style={{
        position: 'fixed',
        left: 12,
        right: 12,
        bottom: 'calc(16px + env(safe-area-inset-bottom, 0px))',
        zIndex: 2300,
        margin: '0 auto',
        maxWidth: 420,
        backgroundColor: 'var(--surface, #fff)',
        color: 'var(--text-primary)',
        borderRadius: 22,
        padding: '16px 18px',
        boxShadow: 'var(--shadow-card)',
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
      }}
    >
      <p style={{ margin: 0, fontSize: 15, fontWeight: 700, lineHeight: 1.4 }}>Part of the app didn&apos;t load</p>
      <p style={{ margin: 0, fontSize: 14, lineHeight: 1.45, color: 'var(--text-secondary)' }}>
        {typed
          ? 'Check your connection, then reload the page. What you typed on this page is not saved and will be lost when you reload.'
          : 'Check your connection, then reload the page.'}
      </p>
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
        <button
          type='button'
          onClick={dismissChunkNotice}
          style={{
            border: 'none',
            background: 'transparent',
            color: 'var(--text-secondary)',
            fontWeight: 700,
            fontSize: 14,
            padding: '10px 14px',
            borderRadius: 999,
            cursor: 'pointer',
          }}
        >
          Not now
        </button>
        <button
          type='button'
          onClick={() => window.location.reload()}
          style={{
            border: 'none',
            background: 'var(--green-primary, #387f6a)',
            color: '#fff',
            fontWeight: 700,
            fontSize: 14,
            padding: '10px 18px',
            borderRadius: 999,
            cursor: 'pointer',
          }}
        >
          Reload
        </button>
      </div>
    </div>
  );
}
