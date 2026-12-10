import React from 'react';

/**
 * Catches render errors so a single bad component does not blank the app.
 *
 * Added because there was no boundary anywhere: any thrown render error showed
 * the user a completely white page with the cause only in the console.
 */
class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error('Render error caught by ErrorBoundary:', error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;

    return (
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          minHeight: '100vh',
          padding: '30px',
          gap: '14px',
          textAlign: 'center',
          backgroundColor: 'var(--bg-primary)',
          color: 'var(--text-primary)',
          fontFamily: 'var(--font-sans)',
        }}
      >
        <h1 style={{ fontSize: '20px', fontWeight: 800 }}>Something went wrong</h1>
        <p style={{ fontSize: '13.5px', color: 'var(--text-secondary)', maxWidth: '440px' }}>
          Meridian hit an unexpected error while rendering this page. Reloading usually fixes it.
        </p>

        {/* The message is useful during development but should not be the
            first thing a user sees, so it is collapsed. */}
        <details style={{ maxWidth: '560px', width: '100%', marginTop: '6px' }}>
          <summary
            style={{
              cursor: 'pointer',
              fontSize: '12px',
              color: 'var(--text-muted)',
              marginBottom: '8px',
            }}
          >
            Technical details
          </summary>
          <pre
            style={{
              textAlign: 'left',
              fontSize: '11.5px',
              padding: '14px',
              borderRadius: '10px',
              backgroundColor: 'var(--bg-input)',
              border: '1px solid var(--border-color)',
              color: 'var(--text-secondary)',
              overflow: 'auto',
              maxHeight: '220px',
              whiteSpace: 'pre-wrap',
            }}
          >
            {String(this.state.error?.stack || this.state.error?.message || this.state.error)}
          </pre>
        </details>

        <button className="btn-primary" onClick={() => window.location.reload()}>
          Reload page
        </button>
      </div>
    );
  }
}

export default ErrorBoundary;
