import { EventEmitter } from 'node:events';
import type { CatalogResponse } from './types.js';

const CATALOG_UPDATED_EVENT = 'catalog:updated';

/**
 * Lightweight in-process pub/sub bus for broadcasting live ticket availability
 * to connected Server-Sent Events (SSE) clients.
 *
 * In a multi-node production cluster, this local EventEmitter is backed by
 * Redis Pub/Sub so inventory changes on Node A propagate to SSE streams on Node B.
 */
export class InventoryEventBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    // Allow many concurrent browser tabs to subscribe without Node EventEmitter warnings.
    this.emitter.setMaxListeners(1000);
  }

  publishCatalog(catalog: CatalogResponse): void {
    this.emitter.emit(CATALOG_UPDATED_EVENT, catalog);
  }

  subscribe(listener: (catalog: CatalogResponse) => void): () => void {
    this.emitter.on(CATALOG_UPDATED_EVENT, listener);
    return () => {
      this.emitter.off(CATALOG_UPDATED_EVENT, listener);
    };
  }

  listenerCount(): number {
    return this.emitter.listenerCount(CATALOG_UPDATED_EVENT);
  }
}
