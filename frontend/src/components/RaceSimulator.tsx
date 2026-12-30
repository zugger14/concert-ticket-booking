export interface RaceSimulationSummary {
  totalRequests: number;
  confirmedCount: number;
  conflictCount: number;
  otherErrors: number;
  durationMs: number;
  remainingVip: number;
  details: string[];
}

interface RaceSimulatorProps {
  simRunning: boolean;
  disabled: boolean;
  simResult: RaceSimulationSummary | null;
  onRunSimulation: () => void;
  onSetLowStock: () => void;
}

export function RaceSimulator({
  simRunning,
  disabled,
  simResult,
  onRunSimulation,
  onSetLowStock,
}: RaceSimulatorProps) {
  return (
    <section className="panel simulator-panel" aria-labelledby="sim-heading">
      <h2 id="sim-heading">3. Live Concurrency & Double-Booking Test</h2>
      <p className="panel-subtitle">
        Sets VIP availability to <strong>exactly 1 ticket</strong> and fires{' '}
        <strong>10 simultaneous HTTP booking requests</strong> from buyers around the world using{' '}
        <code>Promise.all()</code>. Even while simulated payment takes ~100ms, exactly 1 buyer
        succeeds and 9 are cleanly rejected with HTTP 409.
      </p>

      <div className="sim-controls">
        <button
          type="button"
          className="btn btn-primary"
          disabled={disabled}
          onClick={onRunSimulation}
        >
          {simRunning
            ? 'Running 10 Concurrent Requests...'
            : 'Simulate Race Condition (10 Buyers → 1 VIP Ticket)'}
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          disabled={disabled}
          onClick={onSetLowStock}
        >
          Set Low Stock Demo (1 VIP, 2 Front Row, 5 GA)
        </button>
      </div>

      <div aria-live="polite" aria-atomic="true">
        {simResult && (
          <>
            <div className="sim-results">
              <div className="sim-metric">
                <span>Concurrent Requests</span>
                <strong>{simResult.totalRequests}</strong>
              </div>
              <div className="sim-metric">
                <span>Confirmed (HTTP 201)</span>
                <strong style={{ color: 'var(--success-text)' }}>{simResult.confirmedCount}</strong>
              </div>
              <div className="sim-metric">
                <span>Blocked (HTTP 409)</span>
                <strong style={{ color: 'var(--warn-text)' }}>{simResult.conflictCount}</strong>
              </div>
              <div className="sim-metric">
                <span>Remaining VIP</span>
                <strong>{simResult.remainingVip}</strong>
              </div>
              <div className="sim-metric">
                <span>Total Elapsed</span>
                <strong>{simResult.durationMs} ms</strong>
              </div>
            </div>
            <ol className="sim-log">
              {simResult.details.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ol>
          </>
        )}
      </div>
    </section>
  );
}
