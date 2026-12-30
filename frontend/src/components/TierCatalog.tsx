import { formatUsd } from '../api';
import type { TicketTier, TierId } from '../types';

interface TierCatalogProps {
  tiers: TicketTier[];
  quantities: Record<TierId, number>;
  loading: boolean;
  onUpdateQuantity: (tierId: TierId, nextValue: number, maxAvailable: number) => void;
}

export function TierCatalog({
  tiers,
  quantities,
  loading,
  onUpdateQuantity,
}: TierCatalogProps) {
  return (
    <section className="panel" aria-labelledby="catalog-heading">
      <h2 id="catalog-heading">1. Select Ticket Tiers</h2>
      <p className="panel-subtitle">
        Choose 1 or more tickets across any tier. Inventory is locked atomically during checkout and
        synced live across tabs via Server-Sent Events.
      </p>

      {loading ? (
        <p>Loading live ticket availability...</p>
      ) : (
        <ul className="tier-list" role="list">
          {tiers.map((tier) => {
            const qty = quantities[tier.id] ?? 0;
            const soldOut = tier.availableQuantity === 0;
            const lowStock = !soldOut && tier.availableQuantity <= 5;
            const pctAvailable =
              tier.totalQuantity > 0
                ? Math.round((tier.availableQuantity / tier.totalQuantity) * 100)
                : 0;

            return (
              <li
                key={tier.id}
                className={`tier-card ${qty > 0 ? 'tier-selected' : ''} ${soldOut ? 'tier-sold-out' : ''}`}
              >
                <div className="tier-top">
                  <div>
                    <h3 className="tier-name">{tier.name}</h3>
                    <p className="tier-desc">{tier.description}</p>
                  </div>
                  <div className="tier-price">{formatUsd(tier.priceCents)}</div>
                </div>

                <div className="tier-availability">
                  <div className="availability-header">
                    <span>
                      <strong>{tier.availableQuantity}</strong> of {tier.totalQuantity} remaining
                    </span>
                    {soldOut ? (
                      <span className="badge badge-danger">✕ Sold out</span>
                    ) : lowStock ? (
                      <span className="badge badge-warn">! Low stock</span>
                    ) : (
                      <span className="badge badge-success">✓ Available</span>
                    )}
                  </div>
                  <div className="progress-track" aria-hidden="true">
                    <div
                      className={`progress-fill ${soldOut ? 'empty' : lowStock ? 'low' : ''}`}
                      style={{ width: `${pctAvailable}%` }}
                    />
                  </div>
                </div>

                <div className="qty-row">
                  <label htmlFor={`qty-${tier.id}`}>Quantity for {tier.name}</label>
                  <div className="qty-stepper">
                    <button
                      type="button"
                      className="qty-btn"
                      aria-label={`Decrease ${tier.name} quantity`}
                      disabled={soldOut || qty <= 0}
                      onClick={() => onUpdateQuantity(tier.id, qty - 1, tier.availableQuantity)}
                    >
                      −
                    </button>
                    <input
                      id={`qty-${tier.id}`}
                      name={`qty-${tier.id}`}
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      className="qty-input"
                      value={qty}
                      disabled={soldOut}
                      aria-label={`${tier.name} ticket quantity`}
                      onChange={(e) => {
                        const digits = e.target.value.replace(/\D/g, '');
                        onUpdateQuantity(
                          tier.id,
                          digits === '' ? 0 : Number(digits),
                          tier.availableQuantity
                        );
                      }}
                    />
                    <button
                      type="button"
                      className="qty-btn"
                      aria-label={`Increase ${tier.name} quantity`}
                      disabled={soldOut || qty >= tier.availableQuantity}
                      onClick={() => onUpdateQuantity(tier.id, qty + 1, tier.availableQuantity)}
                    >
                      +
                    </button>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
