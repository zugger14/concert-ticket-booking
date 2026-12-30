import type { CatalogResponse } from '../types';

interface StatsBarProps {
  summary: CatalogResponse['summary'];
}

export function StatsBar({ summary }: StatsBarProps) {
  return (
    <section aria-label="Inventory summary" className="stats-grid">
      <div className="stat-card">
        <p className="stat-label">Tickets Available</p>
        <p className="stat-value">{summary.totalAvailable}</p>
      </div>
      <div className="stat-card">
        <p className="stat-label">Tickets Sold / Held</p>
        <p className="stat-value">{summary.totalSold}</p>
      </div>
      <div className="stat-card">
        <p className="stat-label">Total Venue Capacity</p>
        <p className="stat-value">{summary.totalCapacity}</p>
      </div>
      <div className="stat-card">
        <p className="stat-label">Display Currency</p>
        <p className="stat-value">USD ($)</p>
      </div>
    </section>
  );
}
