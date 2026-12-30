import type { CatalogResponse } from '../types';

interface HeaderProps {
  catalog: CatalogResponse | null;
  formattedEventDate: string;
  liveConnected: boolean;
  loading: boolean;
  busy: boolean;
  onRefresh: () => void;
  onReset: () => void;
}

export function Header({
  catalog,
  formattedEventDate,
  liveConnected,
  loading,
  busy,
  onRefresh,
  onReset,
}: HeaderProps) {
  return (
    <header className="site-header">
      <div className="container header-row">
        <div>
          <p className="event-eyebrow">
            Global Concert Ticketing • Priced in USD{' '}
            <span
              className={`live-pill ${liveConnected ? 'live-pill-on' : 'live-pill-off'}`}
              title={
                liveConnected
                  ? 'Connected to Server-Sent Events (/api/tickets/stream) for real-time updates'
                  : 'Reconnecting to live inventory stream'
              }
            >
              {liveConnected ? '● Live Sync' : '○ Syncing...'}
            </span>
          </p>
          <h1 id="main-content" tabIndex={-1}>
            {catalog?.event.name ?? 'Concert Ticket Booking'}
          </h1>
          {catalog && (
            <p className="event-meta">
              {catalog.event.venue} • Local time: {formattedEventDate}
            </p>
          )}
        </div>

        <div className="header-actions">
          <button
            type="button"
            className="btn btn-ghost-dark"
            onClick={onRefresh}
            disabled={loading}
          >
            Refresh Availability
          </button>
          <button
            type="button"
            className="btn btn-ghost-dark"
            onClick={onReset}
            disabled={busy}
          >
            Reset Demo Inventory
          </button>
        </div>
      </div>
    </header>
  );
}
