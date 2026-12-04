import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, concatMap, of, tap } from 'rxjs';
import { API_BASE, TokenStore } from './auth-token.store';

export { API_BASE, authInterceptor } from './auth-token.store';

export type DeliveryMethod = 'freight' | 'pickup';

/** What the API quotes for dispatching this basket to a state. `feeKobo` is
 *  for display only — order creation re-verifies the quote server-side. */
export interface DeliveryQuote {
  status: 'quoted' | 'not_applicable' | 'unserviceable_state' | 'no_rate' | 'empty';
  method: DeliveryMethod;
  sizeClass: string | null;
  zoneName: string | null;
  stateName: string | null;
  feeKobo: number;
  estimate: string;
  freeDeliveryApplied: boolean;
  /** Total basket mass in kg; bulk orders are charged per kg. */
  weightKg?: number | null;
  pricingMode?: 'weight' | 'band' | null;
  /** True when mass came from a size-class estimate rather than a measured SKU. */
  estimated?: boolean;
  quoteId?: string;
  expiresAt?: string;
}

/** Routable destination for dispatching a batch. Matches ShippingAddressDto. */
export interface WholesaleShippingAddress {
  state: string;
  city: string;
  line: string;
  phone: string;
  landmark?: string;
}

/**
 * A variant's availability is a display status only. Stock quantity is derived
 * from the inventory ledger and is never sent to a wholesale buyer - the
 * server re-checks it when the batch is committed.
 */
export type AvailabilityStatus = 'in_stock' | 'out_of_stock' | 'made_to_order';

export interface PricingVariant {
  id: string;
  sku: string;
  size: string | null;
  colour: string | null;
  /** Null when the variant has no photography yet. */
  imageUrl: string | null;
  availabilityStatus: AvailabilityStatus;
  retailPrice: number;
  wholesalePrice: number;
}

export interface PricingProduct {
  id: string;
  name: string;
  category: string | null;
  /** First variant image, or null. The UI has a no-image state for that. */
  imageUrl: string | null;
  retailPrice: number;
  wholesalePrice: number;
  variants: PricingVariant[];
}

export interface Pricing {
  tier: { name: string; discountPercent: number } | null;
  /**
   * False when the account has no tier (or a 0% one), in which case
   * wholesalePrice === retailPrice for every product by construction. The UI
   * must not show a discount comparison in that case.
   */
  hasDiscount: boolean;
  /** Configured minimum for the whole catalogue, not per-account. */
  moq: number;
  total: number;
  data: PricingProduct[];
}

export interface Invoice {
  orderId: string;
  createdAt: string;
  status: string;
  paymentStatus: string;
  totalAmount: number;
  /** Frozen freight charge from the order's shipping snapshot; null when never priced. */
  deliveryFee: number | null;
  items: Array<{ sku: string; quantity: number; unitPrice: number; lineTotal: number }>;
  payments: Array<{ id: string; method: string; amount: number; date: string }>;
}

export interface CustomOrder {
  id: string;
  status: string;
  sizes: string;
  colours: string;
  quantity: number;
  location: string;
  fabricQuality: string;
  description: string;
  desiredDate: string;
  reviewNote: string | null;
  paidAt: string | null;
  referenceImageUrl?: string | null;
  createdAt: string;
}

/**
 * One delivery checkpoint as the API projects it for a wholesale buyer.
 * `zone` and `note` are optional because a customer-facing projection omits
 * them; the UI treats them as absent rather than rendering a blank.
 */
export interface DeliveryCheckpoint {
  zone?: string | null;
  status: string | null;
  note?: string | null;
  at: string | null;
}

/** A leg of the freight journey, some destinations need several. */
export interface DeliveryLegView {
  legNumber: number;
  carrier: string;
  status: 'pending' | 'in_transit' | 'delivered' | 'failed';
  trackingRef: string | null;
  /** Optional: absent from a customer-facing projection. */
  zone?: string | null;
  driverName: string | null;
  checkpoints: DeliveryCheckpoint[];
}

export interface WholesaleTracking {
  status: string;
  deliveredAt: string | null;
  /**
   * `note` is optional: a customer-facing projection omits it, because it is
   * staff-authored free text. The page already falls back to its own copy when
   * it is absent.
   */
  events: Array<{ status: string; note?: string | null; createdAt: string }>;
  deliveries: DeliveryLegView[];
}

@Injectable({ providedIn: 'root' })
export class ApiService {
  private readonly http = inject(HttpClient);
  private readonly store = inject(TokenStore);

  login(email: string, password: string): Observable<{ accessToken: string }> {
    return this.http
      .post<{ accessToken: string }>(`${API_BASE}/auth/login`, { email, password })
      .pipe(tap((res) => this.store.set(res.accessToken)));
  }

  logout(): void {
    this.http.post(`${API_BASE}/auth/logout`, {}).subscribe({
      complete: () => this.store.set(null),
      error: () => this.store.set(null),
    });
  }

  forgotPassword(email: string): Observable<{ message: string }> {
    return this.http.post<{ message: string }>(`${API_BASE}/auth/forgot-password`, { email });
  }

  get isLoggedIn(): boolean {
    return !!this.store.token();
  }

  /** Signed-in buyer profile (name drives the W2 identity card). */
  me(): Observable<{ id: string; email: string; role: string; name: string }> {
    return this.http.get<{ id: string; email: string; role: string; name: string }>(
      `${API_BASE}/auth/me`,
    );
  }

  notifications(): Observable<{
    data: Array<{ id: string; type: string; message: string; sentAt: string }>;
    total: number;
  }> {
    return this.http.get<{
      data: Array<{ id: string; type: string; message: string; sentAt: string }>;
      total: number;
    }>(`${API_BASE}/notifications`);
  }

  /** Find one catalogue product across every page, not just the first. */
  findPricedProduct(id: string): Observable<PricingProduct | null> {
    return this.pricing(1, 100).pipe(
      concatMap((first) => this.scanPricingPages(first, id, 2)),
    );
  }

  private scanPricingPages(
    current: Pricing,
    id: string,
    nextPage: number,
  ): Observable<PricingProduct | null> {
    const found = current.data.find((product) => product.id === id);
    if (found) return of(found);
    if (current.data.length === 0 || current.data.length >= current.total) return of(null);
    return this.pricing(nextPage, 100).pipe(
      concatMap((page) => this.scanPricingPages(page, id, nextPage + 1)),
    );
  }

  /**
   * Tier-priced catalogue, one page at a time. The response carries the
   * catalogue's `total`, so the page knows when to stop paging in.
   */
  pricing(page = 1, limit = 50): Observable<Pricing> {
    return this.http.get<Pricing>(`${API_BASE}/wholesale/pricing?page=${page}&limit=${limit}`);
  }

  /**
   * Derived stock for the given variants.
   *
   * `null` means "not stocked" - a made-to-order variant or an unknown id.
   * A number is informational only: the order service re-derives stock from
   * the ledger when the batch is committed, so this can go stale between
   * load and checkout.
   */
  stock(variantIds: string[]): Observable<Record<string, number | null>> {
    if (variantIds.length === 0) return of({});
    const q = variantIds.join(',');
    return this.http.get<Record<string, number | null>>(
      `${API_BASE}/wholesale/stock?variantIds=${q}`,
    );
  }

  applyForAccount(): Observable<unknown> {
    return this.http.post(`${API_BASE}/wholesale/accounts`, {});
  }

  /**
   * Public wholesale application. No token is attached -- this is the path a
   * first-time buyer takes before they have an account, so it provisions one.
   */
  applyForAccess(payload: {
    name: string;
    email: string;
    password: string;
    businessName: string;
    buyerType: string;
    businessPhone?: string;
    city: string;
    state: string;
    openingVolume?: number;
  }): Observable<{ id: string }> {
    return this.http.post<{ id: string }>(`${API_BASE}/wholesale/apply`, payload);
  }

  /** Order items with variant ids, needed to attach a return to the right line. */
  orderDetail(orderId: string): Observable<{
    items: Array<{ variant: { id: string; sku: string }; quantity: number }>;
  }> {
    return this.http.get<{ items: Array<{ variant: { id: string; sku: string }; quantity: number }> }>(
      `${API_BASE}/orders/${encodeURIComponent(orderId)}`,
    );
  }

  submitReview(
    orderId: string,
    input: { variantId: string; rating: number; comment?: string },
  ): Observable<unknown> {
    return this.http.post(`${API_BASE}/orders/${encodeURIComponent(orderId)}/review`, input);
  }

  requestReturn(input: {
    orderId: string;
    variantId: string;
    reason: string;
    quantity?: number;
  }): Observable<unknown> {
    return this.http.post(`${API_BASE}/returns`, input);
  }

  invoices(page = 1, limit = 100): Observable<{ data: Invoice[]; total: number }> {
    return this.http.get<{ data: Invoice[]; total: number }>(`${API_BASE}/wholesale/invoices`, {
      params: { page, limit },
    });
  }

  /** Find one invoice across the whole history, not just the first page. */
  invoiceById(orderId: string): Observable<Invoice | null> {
    return this.invoices(1, 100).pipe(
      concatMap((first) => this.scanPages(first, orderId, 2)),
    );
  }

  private scanPages(
    current: { data: Invoice[]; total: number },
    orderId: string,
    nextPage: number,
  ): Observable<Invoice | null> {
    const found = current.data.find((invoice) => invoice.orderId === orderId);
    if (found) return of(found);
    if (current.data.length === 0 || current.data.length >= current.total) return of(null);
    return this.invoices(nextPage, 100).pipe(
      concatMap((page) => this.scanPages(page, orderId, nextPage + 1)),
    );
  }

  /** Asks what dispatch costs for this basket and destination. Public route,
   *  quoteId is what order creation is verified against. */
  deliveryQuote(request: {
    state: string;
    lines: Array<{ variantId: string; quantity: number; unitPrice: number }>;
    method: DeliveryMethod;
    subtotal: number;
  }): Observable<DeliveryQuote> {
    return this.http.post<DeliveryQuote>(`${API_BASE}/checkout-shipping/quote`, request);
  }

  placeOrder(
    items: Array<{ variantId: string; quantity: number }>,
    options?: {
      deliveryMethod?: DeliveryMethod;
      customerNote?: string;
      shippingAddress?: WholesaleShippingAddress;
      deliveryQuoteId?: string;
    },
  ): Observable<{ id: string; totalAmount: number }> {
    const note = options?.customerNote?.trim();
    return this.http.post<{ id: string; totalAmount: number }>(`${API_BASE}/orders`, {
      items,
      source: 'wholesale_portal',
      ...(options?.deliveryMethod ? { deliveryMethod: options.deliveryMethod } : {}),
      ...(options?.shippingAddress ? { shippingAddress: options.shippingAddress } : {}),
      ...(options?.deliveryQuoteId ? { quoteId: options.deliveryQuoteId } : {}),
      ...(note ? { customerNote: note } : {}),
    });
  }

  reorder(orderId: string): Observable<{ id: string }> {
    return this.http.post<{ id: string }>(`${API_BASE}/orders/${orderId}/reorder`, {});
  }

  tracking(orderId: string): Observable<WholesaleTracking> {
    return this.http.get<WholesaleTracking>(`${API_BASE}/orders/${orderId}/tracking`);
  }

  /**
   * Settles one invoice with Paystack, in full.
   *
   * The route already existed and already allowed an authenticated wholesale
   * buyer; nothing in this app called it, so the money could only ever be
   * recorded offline by staff. `amount` is the invoice total because wholesale
   * is full payment upfront — the API rejects any other figure (appendix 08),
   * so this sends the total rather than inviting an entry.
   *
   * Callers must leave the app: Paystack hosts the payment and redirects back.
   */
  payWithPaystack(orderId: string, amount: number): Observable<{ authorizationUrl: string }> {
    return this.http.post<{ authorizationUrl: string }>(`${API_BASE}/orders/${orderId}/payment`, {
      method: 'paystack',
      amount,
    });
  }

  /**
   * Live status push for one order. Uses `fetch` + a stream reader rather than
   * `EventSource`, which cannot send an Authorization header and would force
   * the token into a query string. Frames are notifications only, this
   * re-fetches `tracking()`. Resolves quietly on error; the caller falls back
   * to polling.
   */
  async orderStream(
    orderId: string,
    onEvent: (kind: 'open' | 'status') => void,
    signal: AbortSignal,
  ): Promise<void> {
    const token = this.store.token();
    if (!token) return;
    let response: Response;
    try {
      response = await fetch(`${API_BASE}/orders/${orderId}/stream`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' },
        signal,
      });
    } catch {
      return;
    }
    if (!response.ok || !response.body) return;

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        // SSE frames are separated by a blank line.
        let split: number;
        while ((split = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, split);
          buffer = buffer.slice(split + 2);
          for (const line of frame.split('\n')) {
            if (!line.startsWith('event:')) continue;
            const kind = line.slice(6).trim();
            if (kind === 'open' || kind === 'status') onEvent(kind);
          }
        }
      }
    } catch {
      /* aborted or network dropped - caller falls back to polling */
    }
  }

  /** Socket.IO notifications only prompt a fresh authorized tracking request. */
  async orderSocketStream(
    orderId: string,
    onEvent: (kind: 'open' | 'status') => void,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted) return;
    const { io } = await import('socket.io-client');
    if (signal.aborted) return;

    const socket = io(new URL(API_BASE, window.location.origin).origin, {
      withCredentials: true,
      reconnection: false,
      auth: (callback) => callback({ token: this.store.token() }),
    });

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', finish);
        socket.removeAllListeners();
        socket.disconnect();
        resolve();
      };
      signal.addEventListener('abort', finish, { once: true });
      socket.on('connect', () => {
        socket.emit('order:subscribe', { orderId }, (response: { ok?: boolean }) => {
          if (!response?.ok) return finish();
          onEvent('open');
        });
      });
      socket.on('order:updated', (event: { orderId?: string }) => {
        if (event.orderId === orderId) onEvent('status');
      });
      socket.on('connect_error', finish);
      socket.on('disconnect', finish);
    });
  }

  // --- Custom design requests (post-MVP module, now live) ---
  customOrders(): Observable<{ data: CustomOrder[]; total: number }> {
    return this.http.get<{ data: CustomOrder[]; total: number }>(`${API_BASE}/custom-orders`);
  }

  submitCustomOrder(body: {
    sizes: string;
    colours: string;
    quantity: number;
    location: string;
    fabricQuality: string;
    description: string;
    desiredDate: string;
    referenceImageUrl?: string;
  }): Observable<CustomOrder> {
    return this.http.post<CustomOrder>(`${API_BASE}/custom-orders`, body);
  }

  uploadCustomReferenceImage(file: File): Observable<{ url: string }> {
    const body = new FormData();
    body.append('file', file, file.name);
    return this.http.post<{ url: string }>(`${API_BASE}/custom-orders/reference-image`, body);
  }

  quotation(id: string): Observable<{ amount: number; note: string | null } | null> {
    return this.http.get<{ amount: number; note: string | null } | null>(
      `${API_BASE}/custom-orders/${id}/quotation`,
    );
  }

  acceptQuote(id: string): Observable<unknown> {
    return this.http.post(`${API_BASE}/custom-orders/${id}/accept-quote`, {});
  }

  decideSample(id: string, approved: boolean, note?: string): Observable<unknown> {
    return this.http.post(`${API_BASE}/custom-orders/${id}/sample-approval`, { approved, note });
  }
}
