/**
 * Shared loading states. Every page that waits on the server shows moving
 * skeletons and a spinner instead of a static "Loading…" line, so a slow
 * network never looks like a frozen app.
 */

export function Spinner({ className = '' }: { className?: string }) {
  return <span className={'spinner' + (className ? ' ' + className : '')} aria-hidden="true" />;
}

interface LoadingProps {
  label?: string;
  /** `panel` draws card-shaped skeletons; `rows` draws compact list rows. */
  variant?: 'panel' | 'rows' | 'inline';
  rows?: number;
}

export function Loading({ label = 'Loading…', variant = 'panel', rows = 3 }: LoadingProps) {
  if (variant === 'inline') {
    return (
      <span className="loading-inline" role="status" aria-live="polite">
        <Spinner />
        <span>{label}</span>
      </span>
    );
  }

  return (
    <div className="loading-block" role="status" aria-live="polite" aria-busy="true">
      <div className="loading-head">
        <Spinner />
        <span className="loading-label">{label}</span>
        <span className="loading-dots" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
      </div>
      <div className={'loading-skeletons loading-skeletons--' + variant}>
        {Array.from({ length: rows }).map((_, i) => (
          <span className="skeleton" style={{ animationDelay: `${i * 120}ms` }} key={i} />
        ))}
      </div>
    </div>
  );
}

/** Small inline spinner for buttons whose text changes while busy. */
export function Busy({ label = 'Working…' }: { label?: string }) {
  return (
    <span className="busy-label">
      <Spinner />
      <span>{label}</span>
    </span>
  );
}
