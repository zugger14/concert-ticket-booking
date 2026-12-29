import crypto from 'node:crypto';
import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import type { BookingService } from './bookingService.js';
import { AppError, ValidationError } from './types.js';
import { parseCreateBookingInput } from './validation.js';

const resetSchema = z
  .object({
    capacities: z
      .object({
        VIP: z.number().int().min(0).max(10000).optional(),
        FRONT_ROW: z.number().int().min(0).max(10000).optional(),
        GA: z.number().int().min(0).max(10000).optional(),
      })
      .optional(),
  })
  .optional();

/**
 * Builds the Express application cleanly separated from server startup (`index.ts`)
 * so integration & concurrency tests can run directly against `app` via Supertest.
 */
export function createApp(bookingService: BookingService) {
  const app = express();

  app.use(cors());
  app.use(express.json({ limit: '64kb' }));

  // Health endpoint for load balancers / readiness probes (key for 99.99% HA)
  app.get('/api/health', (_req: Request, res: Response) => {
    const catalog = bookingService.getCatalog();
    res.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      totalAvailableTickets: catalog.summary.totalAvailable,
    });
  });

  // GET /api/tickets — View catalog, USD pricing, and live availability per tier
  app.get('/api/tickets', (_req: Request, res: Response, next: NextFunction) => {
    try {
      const catalog = bookingService.getCatalog();
      res.json(catalog);
    } catch (error) {
      next(error);
    }
  });

  // GET /api/bookings — View recent bookings
  app.get('/api/bookings', (req: Request, res: Response, next: NextFunction) => {
    try {
      const rawLimit = Number(req.query.limit ?? 50);
      const limit = Number.isFinite(rawLimit) ? rawLimit : 50;
      const bookings = bookingService.listBookings(limit);
      res.json({ bookings });
    } catch (error) {
      next(error);
    }
  });

  // GET /api/bookings/:id — Fetch a single booking receipt
  app.get('/api/bookings/:id', (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id);
      const booking = bookingService.getBookingById(id);
      res.json({ booking });
    } catch (error) {
      next(error);
    }
  });

  // POST /api/bookings — Concurrency-safe booking with Idempotency-Key support
  app.post('/api/bookings', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseCreateBookingInput(req.body);

      const headerKey = req.header('Idempotency-Key')?.trim();
      if (headerKey && headerKey.length > 128) {
        throw new ValidationError('Idempotency-Key header must be 128 characters or fewer.');
      }

      // If the client doesn't pass an Idempotency-Key, generate a unique one per request.
      // Clients (like our React UI) SHOULD pass a deterministic UUID per checkout attempt
      // so network retries or accidental double-clicks return the exact same booking.
      const idempotencyKey = headerKey || crypto.randomUUID();
      const booking = await bookingService.createBooking(input, idempotencyKey);

      res.setHeader('Idempotency-Key', idempotencyKey);

      if (booking.idempotentReplay) {
        res.status(booking.status === 'FAILED' ? 402 : 200).json({ booking });
        return;
      }

      if (booking.status === 'FAILED') {
        // 402 Payment Required signals payment decline while returning the FAILED receipt
        // and confirming reserved tickets were safely released back to inventory.
        res.status(402).json({
          error: {
            code: 'PAYMENT_FAILED',
            message: booking.failureReason ?? 'Payment failed. Reserved tickets have been released.',
          },
          booking,
        });
        return;
      }

      res.status(201).json({ booking });
    } catch (error) {
      next(error);
    }
  });

  // POST /api/demo/reset — Reset ticket inventory for demos and race-condition testing
  app.post('/api/demo/reset', (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = resetSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid reset payload', parsed.error.flatten());
      }
      const catalog = bookingService.resetDemoState(parsed.data?.capacities);
      res.json(catalog);
    } catch (error) {
      next(error);
    }
  });

  // Centralized error handler mapping domain errors to clean JSON responses
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
      res.status(err.statusCode).json({
        error: {
          code: err.code,
          message: err.message,
          details: err.details,
        },
      });
      return;
    }

    // Handle malformed JSON bodies from express.json()
    if (err instanceof SyntaxError && 'status' in err && (err as { status?: number }).status === 400) {
      res.status(400).json({
        error: {
          code: 'INVALID_JSON',
          message: 'Request body must be valid JSON.',
        },
      });
      return;
    }

    console.error('[Unhandled Error]', err);
    res.status(500).json({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'An unexpected error occurred.',
      },
    });
  });

  return app;
}
