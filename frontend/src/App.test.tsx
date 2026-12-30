import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import type { CatalogResponse } from './types';

const MOCK_CATALOG: CatalogResponse = {
  event: {
    id: 'evt-global-live-2027',
    name: 'Global Horizons World Tour — Live in Concert',
    venue: 'Metropolis Arena',
    dateIso: '2027-06-18T19:30:00.000Z',
    currency: 'USD',
  },
  tiers: [
    {
      id: 'VIP',
      name: 'VIP',
      description: 'Backstage lounge',
      priceCents: 10000,
      priceUsd: 100,
      totalQuantity: 20,
      availableQuantity: 5,
      reservedOrSoldQuantity: 15,
      updatedAt: '2027-01-01T00:00:00.000Z',
    },
    {
      id: 'FRONT_ROW',
      name: 'Front Row',
      description: 'Front stage seating',
      priceCents: 5000,
      priceUsd: 50,
      totalQuantity: 50,
      availableQuantity: 0,
      reservedOrSoldQuantity: 50,
      updatedAt: '2027-01-01T00:00:00.000Z',
    },
    {
      id: 'GA',
      name: 'General Admission (GA)',
      description: 'Main floor',
      priceCents: 1000,
      priceUsd: 10,
      totalQuantity: 150,
      availableQuantity: 100,
      reservedOrSoldQuantity: 50,
      updatedAt: '2027-01-01T00:00:00.000Z',
    },
  ],
  summary: {
    totalCapacity: 220,
    totalAvailable: 105,
    totalSold: 115,
  },
};

describe('Concert Ticket Booking Frontend', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/tickets') && !url.includes('/stream')) {
          return new Response(JSON.stringify(MOCK_CATALOG), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/api/bookings') && (!init?.method || init.method === 'GET')) {
          return new Response(JSON.stringify({ bookings: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/api/bookings') && init?.method === 'POST') {
          return new Response(
            JSON.stringify({
              booking: {
                id: 'BK-UI001',
                idempotencyKey: 'test-key',
                userName: 'Maya Lin',
                userCountry: 'United States',
                status: 'CONFIRMED',
                currency: 'USD',
                totalCents: 11000,
                totalUsd: 110,
                paymentReference: 'PAY-ABC123',
                failureReason: null,
                items: [
                  {
                    tierId: 'VIP',
                    tierName: 'VIP',
                    quantity: 1,
                    unitPriceCents: 10000,
                    subtotalCents: 10000,
                  },
                  {
                    tierId: 'GA',
                    tierName: 'General Admission (GA)',
                    quantity: 1,
                    unitPriceCents: 1000,
                    subtotalCents: 1000,
                  },
                ],
                createdAt: '2027-01-01T00:00:00.000Z',
                updatedAt: '2027-01-01T00:00:00.000Z',
                expiresAt: '2027-01-01T00:05:00.000Z',
              },
            }),
            { status: 201, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response('{}', { status: 404 });
      })
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('renders all three USD ticket tiers and disables controls on sold-out tiers', async () => {
    render(<App />);

    expect(await screen.findByText('$100.00')).toBeInTheDocument();
    expect(screen.getByText('$50.00')).toBeInTheDocument();
    expect(screen.getByText('$10.00')).toBeInTheDocument();

    // Front Row is sold out -> its "+" button must be disabled
    expect(screen.getByLabelText('Increase Front Row quantity')).toBeDisabled();
    expect(screen.getByText('✕ Sold out')).toBeInTheDocument();
  });

  it('calculates multi-tier USD total and sends Idempotency-Key header on booking submission', async () => {
    render(<App />);
    await screen.findByText('$100.00');

    // Select 1 VIP ($100) + 1 GA ($10) = $110.00
    fireEvent.click(screen.getByLabelText('Increase VIP quantity'));
    fireEvent.click(screen.getByLabelText('Increase General Admission (GA) quantity'));

    const submitBtn = screen.getByRole('button', { name: /Book 2 Tickets — \$110\.00/i });
    expect(submitBtn).toBeEnabled();

    fireEvent.click(submitBtn);

    expect(await screen.findByText(/Booking Confirmed — BK-UI001/i)).toBeInTheDocument();

    const fetchMock = vi.mocked(fetch);
    const postCall = fetchMock.mock.calls.find(
      ([url, init]) => String(url).includes('/api/bookings') && init?.method === 'POST'
    );
    expect(postCall).toBeDefined();
    const headers = postCall?.[1]?.headers as Record<string, string>;
    expect(headers['Idempotency-Key']).toBeTruthy();

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Test Idempotent Retry/i })).toBeInTheDocument();
    });
  });
});
