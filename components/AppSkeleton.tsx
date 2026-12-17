/**
 * What the server sends while the saved state is being read (store/provider):
 * the paper ground, the wordmark where the header puts it, and a quiet card
 * shape. Static on purpose: it says nothing about being signed in or out, so
 * nobody sees a "signed out" screen before their session is restored, and it
 * renders the same on the server and in the browser's first render (no
 * hydration mismatch).
 */
export default function AppSkeleton() {
  return (
    <div
      aria-busy='true'
      aria-label='Loading'
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100vh',
        maxWidth: 'var(--max-width, 400px)',
        margin: '0 auto',
        padding: '0 16px',
      }}
    >
      <div style={{ height: 'var(--header-height, 64px)', display: 'flex', alignItems: 'center', flex: '0 0 auto' }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src='/images/yoma-logo.png' alt='' style={{ height: 32, width: 'auto', objectFit: 'contain' }} />
      </div>
      <div
        style={{
          flex: '1 1 auto',
          margin: '8px 0 112px',
          borderRadius: 22,
          background: 'var(--surface-2, #efece0)',
        }}
      />
    </div>
  );
}
