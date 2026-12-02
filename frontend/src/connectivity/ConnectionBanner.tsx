import { useConnectivity } from './ConnectivityContext';

/**
 * Floating connection status. Stays out of the layout while the link is fine
 * and turns into an unmissable retry card the moment the server disappears.
 */
export function ConnectionBanner() {
  const { status, failures, justReconnected, retryNow, latencyMs } = useConnectivity();

  if (justReconnected) {
    return (
      <div className="conn-banner conn-banner--ok" role="status">
        <span className="conn-dot conn-dot--ok" aria-hidden="true" />
        <span className="conn-banner-text">
          <strong>Back online</strong>
          <small>Server reachable{latencyMs != null ? ` · ${latencyMs} ms` : ''}</small>
        </span>
        <button type="button" className="conn-action" onClick={() => window.location.reload()}>
          Reload data
        </button>
      </div>
    );
  }

  if (status !== 'offline') return null;

  // After a while the server is probably not coming back on its own: the
  // server PC may have a new address, or this PC's launcher minted a renewed
  // certificate. Only the shortcut performs discovery and re-pins it.
  const persistent = failures >= 8;

  return (
    <div className="conn-banner conn-banner--down" role="alert" aria-live="assertive">
      <span className="conn-spinner" aria-hidden="true" />
      <span className="conn-banner-text">
        <strong>{persistent ? 'Still not reachable' : 'Server not reachable'}</strong>
        <small>
          {persistent
            ? 'Close this window and open the City Square POS shortcut again to look for the server on the network.'
            : `Reconnecting… ${failures > 1 ? `attempt ${failures}` : 'checking the network'}`}
        </small>
      </span>
      <button type="button" className="conn-action" onClick={retryNow}>
        Retry now
      </button>
      {persistent && (
        <button type="button" className="conn-action" onClick={() => window.location.reload()}>
          Reload
        </button>
      )}
    </div>
  );
}
