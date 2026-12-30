import { formatUsd } from '../api';
import type { Booking } from '../types';

interface BookingsTableProps {
  bookings: Booking[];
}

export function BookingsTable({ bookings }: BookingsTableProps) {
  return (
    <section className="panel" aria-labelledby="bookings-heading">
      <h2 id="bookings-heading">4. Recent Bookings Ledger</h2>
      <p className="panel-subtitle">
        Every booking attempt is persisted transactionally (including failed payments whose tickets
        were atomically rolled back).
      </p>

      {bookings.length === 0 ? (
        <p style={{ color: 'var(--text-muted)', margin: 0 }}>
          No bookings yet. Reserve tickets above or run the concurrency test to see live records.
        </p>
      ) : (
        <div
          className="table-wrapper"
          tabIndex={0}
          role="region"
          aria-labelledby="bookings-table-caption"
        >
          <table className="bookings-table">
            <caption id="bookings-table-caption">
              Latest {bookings.length} concert ticket booking record
              {bookings.length === 1 ? '' : 's'}
            </caption>
            <thead>
              <tr>
                <th scope="col">Booking ID</th>
                <th scope="col">Buyer</th>
                <th scope="col">Tickets</th>
                <th scope="col">Total (USD)</th>
                <th scope="col">Status</th>
                <th scope="col">Payment / Notes</th>
              </tr>
            </thead>
            <tbody>
              {bookings.map((booking) => (
                <tr key={booking.id}>
                  <th scope="row">{booking.id}</th>
                  <td>
                    <div>{booking.userName}</div>
                    <small style={{ color: 'var(--text-muted)' }}>{booking.userCountry}</small>
                  </td>
                  <td>
                    {booking.items.map((item) => (
                      <div key={item.tierId}>
                        {item.quantity} × {item.tierName}
                      </div>
                    ))}
                  </td>
                  <td>
                    <strong>{formatUsd(booking.totalCents)}</strong>
                  </td>
                  <td>
                    {booking.status === 'CONFIRMED' && (
                      <span className="badge badge-success">✓ Confirmed</span>
                    )}
                    {booking.status === 'FAILED' && (
                      <span className="badge badge-danger">✕ Failed (Released)</span>
                    )}
                    {booking.status === 'PENDING' && (
                      <span className="badge badge-warn">… Pending</span>
                    )}
                    {booking.status === 'EXPIRED' && (
                      <span className="badge badge-neutral">⏱ Expired</span>
                    )}
                  </td>
                  <td>
                    {booking.paymentReference ? (
                      <code>{booking.paymentReference}</code>
                    ) : (
                      <span>{booking.failureReason ?? '—'}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
