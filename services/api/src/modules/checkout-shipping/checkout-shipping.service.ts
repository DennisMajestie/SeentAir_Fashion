import { Inject, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { AuthenticatedUser } from '../../common/interfaces';
import { computeTotals, toKobo } from '../orders/order-totals';
import { DeliveryMethod } from '../orders/entities/order.entity';
import { PlatformSettingsService } from '../platform-settings/platform-settings.service';
import { CheckoutShippingQuote } from './entities/checkout-shipping-quote.entity';
import { matchState, stateNameFor } from './nigerian-states';
import { signQuoteToken } from './quote-token';
import { BASKET_SIZE_CLASS_RESOLVER, BasketSizeClassResolver } from './basket-size-class-resolver';
import { BASKET_WEIGHT_RESOLVER, BasketWeightResolver } from './basket-weight.resolver';
import {
  DELIVERY_PRICING_PROVIDER,
  DeliveryPricingProvider,
} from './delivery-pricing.provider';
import { ProductSizeClass } from './shipping-size-class';
import { ZoneRateProvider } from './zone-rate.provider';

export const ZONE_RATE_PROVIDER = 'ZONE_RATE_PROVIDER';


/**
 * Why a quote is what it is. Every outcome is explicit: an address we do not
 * serve, or a combination with no price, comes back as its own status rather
 * than a zero fee, so "free delivery" can never be confused with "we have not
 * worked this out yet".
 */
export enum QuoteStatus {
  /** Priced. */
  QUOTED = 'quoted',
  /** The feature is switched off: no fee, no commitment. */
  NOT_APPLICABLE = 'not_applicable',
  /** The state is not in any zone yet. */
  UNSERVICEABLE_STATE = 'unserviceable_state',
  /** The state is served, but this size class / method has no price set. */
  NO_RATE = 'no_rate',
  /** Signed in, or checking out as a guest, but the basket is empty. */
  EMPTY = 'empty',
}

export interface QuoteRequest {
  /** Canonical state key or free text; matched tolerantly. */
  state: string;
  /** One entry per cart line. Quantities only - prices are not trusted. */
  lines: {
    variantId?: string;
    sizeClass?: string | null;
    quantity: number;
    unitPrice?: number;
  }[];
  method: DeliveryMethod;
  /** The storefront's own subtotal, used only for the free-delivery threshold. */
  subtotal: number;
}

export interface QuoteOption {
  status: QuoteStatus;
  method: DeliveryMethod;
  sizeClass: ProductSizeClass | null;
  zoneName: string | null;
  stateName: string | null;
  /** Kobo, so the client cannot do float arithmetic on it. */
  feeKobo: number;
  /** A short, shopper-readable summary. */
  estimate: string;
  freeDeliveryApplied: boolean;
  /** Total basket mass in kg. Powers per-kg pricing for bulk orders. */
  weightKg: number | null;
  /** `weight` when charged per kg, `band` for the flat size-class fallback. */
  pricingMode: 'weight' | 'band' | null;
  /** True when the mass came from a size-class estimate rather than a measured SKU. */
  estimated: boolean;

  /** Present only when status is QUOTED. */
  quoteToken?: string;
  /** Stored quote id. Present only when status is QUOTED. */
  quoteId?: string;
  expiresAt?: Date;
}

/**
 * Turns a destination and a basket into a delivery fee.
 *
 * Prices are never taken from the request: the lines contribute quantities and
 * size classes only, and the fee comes from the rate tables. `subtotal` is
 * supplied by the caller and is used solely to decide whether a free-delivery
 * threshold has been met - it can lower a fee but never invent one, so passing
 * a wrong subtotal cannot create a discount that did not exist.
 */
@Injectable()
export class CheckoutShippingService {
  constructor(
    @Inject(ZONE_RATE_PROVIDER) private readonly provider: ZoneRateProvider,
    private readonly settings: PlatformSettingsService,
    private readonly config: ConfigService,
    @InjectRepository(CheckoutShippingQuote)
    private readonly quoteRepo: Repository<CheckoutShippingQuote>,
    @Inject(BASKET_SIZE_CLASS_RESOLVER)
    private readonly resolver: BasketSizeClassResolver,
    @Inject(BASKET_WEIGHT_RESOLVER) private readonly weights: BasketWeightResolver,
    @Inject(DELIVERY_PRICING_PROVIDER) private readonly pricing: DeliveryPricingProvider,
  ) {}


  private get signingSecret(): string {
    return (
      this.config.get<string>('QUOTE_SIGNING_SECRET') ??
      this.config.get<string>('auth.secret') ??
      'dev-only-secret'
    );
  }

  async quote(request: QuoteRequest, _actor: AuthenticatedUser | null, now: Date): Promise<QuoteOption> {
    const settings = await this.settings.get();

    if (!settings.shippingEnabled) {
      return this.notApplicable(request, 'Delivery is not being charged for this order.');
    }

    const quantityTotal = (request.lines ?? []).reduce(
      (sum, line) => sum + Math.max(0, Math.trunc(line.quantity ?? 0)),
      0,
    );
    if (quantityTotal <= 0) {
      return { ...this.blank(request), status: QuoteStatus.EMPTY, estimate: 'Nothing to ship yet.' };
    }

    const stateKey = matchState(request.state);
    if (!stateKey) {
      return {
        ...this.blank(request),
        status: QuoteStatus.UNSERVICEABLE_STATE,
        estimate:
          'We do not deliver to that state yet. Choose a different state or contact us for a quote.',
      };
    }

    // One basket may hold several size classes; the heaviest sets the rate.
    const sizeClass = await this.resolver.heaviest(request.lines ?? []);
    const zone = await this.provider.findZoneForState(stateKey, now);
    if (!zone) {
      return {
        ...this.blank(request),
        status: QuoteStatus.UNSERVICEABLE_STATE,
        stateName: stateNameFor(stateKey),
        estimate:
          'We do not deliver to that state yet. Choose a different state or contact us for a quote.',
      };
    }

    // Mass comes from the catalogue and is multiplied by quantity, so a 20-piece
    // wholesale order no longer pays the same flat fee as a single garment.
    const weight = await this.weights.resolve(request.lines ?? []);
    const weightKg = Math.round((weight.grams / 1000) * 1000) / 1000;
    const weightRate =
      request.method === DeliveryMethod.FREIGHT
        ? await this.pricing.findByZone(zone.name)
        : null;
    const rate = await this.provider.findRate(zone.id, sizeClass, request.method, now);
    if (!rate && !weightRate) {
      return {
        ...this.blank(request),
        status: QuoteStatus.NO_RATE,
        sizeClass,
        zoneName: zone.name,
        stateName: zone.state,
        estimate: 'Delivery to this state is being confirmed. We will quote it before you pay.',
      };
    }

    // Weight rates are the documented rule (base + per kg). The size-band rate
    // stays as a fallback for zones an operator has not priced per kg yet.
    const useWeight = !!weightRate && weight.grams > 0;
    const pricingMode: 'weight' | 'band' = useWeight ? 'weight' : 'band';
    const deliveryFee = useWeight
      ? Math.round((weightRate!.baseFee + weightRate!.pricePerKg * weightKg) * 100) / 100
      : rate!.fee;
    const feeKobo = toKobo(deliveryFee);
    const totals = computeTotals({
      lines: [{ unitPrice: request.subtotal, quantity: 1 }],
      deliveryFee,

      settings: {
        vatEnabled: settings.vatEnabled,
        vatRatePercent: settings.vatRatePercent,
        pricesIncludeVat: settings.pricesIncludeVat,
        deliveryTaxable: settings.deliveryTaxable,
        deliveryEnabled: settings.shippingEnabled,
        freeDeliveryThreshold: settings.freeDeliveryThreshold,
      },
    });

    const payableKobo = feeKobo - toKobo(totals.deliveryWaived);
    const expiresAt = new Date(now.getTime() + settings.quoteExpiryMinutes * 60_000);
    const quoteToken = signQuoteToken(
      {
        zoneId: zone.id,
        sizeClass,
        method: request.method,
        feeKobo: String(payableKobo),
        expiresAt: expiresAt.getTime(),
      },
      this.signingSecret,
    );

    // The stored row is what makes the quote single-use: an order consumes it
    // by writing its own id, and the unique constraint then refuses a second
    // use. The signed token is still returned for clients that only need to
    // display the figure.
    const quote = await this.quoteRepo.save(
      this.quoteRepo.create({
        customerId: _actor?.id ?? null,
        stateKey,
        zoneId: zone.id,
        zoneName: zone.name,
        method: request.method,
        sizeClass,
        fee: payableKobo / 100,
        weightGrams: weight.grams,
        pricingMode,
        subtotal: request.subtotal,

        total: totals.total,
        cart: (request.lines ?? []).map((l) => ({
          variantId: l.variantId ?? '',
          quantity: Math.max(0, Math.trunc(l.quantity ?? 0)),
          unitPriceKobo: toKobo(l.unitPrice ?? 0),
        })),
        settingsVersion: {
          vatEnabled: settings.vatEnabled,
          vatRatePercent: settings.vatRatePercent,
          pricesIncludeVat: settings.pricesIncludeVat,
          deliveryTaxable: settings.deliveryTaxable,
          freeDeliveryThreshold: settings.freeDeliveryThreshold,
        },
        expiresAt,
        orderId: null,
        consumedAt: null,
      }),
    );

    return {
      status: QuoteStatus.QUOTED,
      quoteId: quote.id,
      method: request.method,
      sizeClass,
      zoneName: zone.name,
      stateName: zone.state,
      feeKobo: payableKobo,
      estimate:
        totals.deliveryWaived > 0
          ? 'Free delivery applied.'
          : `Delivery to ${zone.state}: ${(payableKobo / 100).toFixed(2)}.`,
      freeDeliveryApplied: totals.deliveryWaived > 0,
      weightKg,
      pricingMode,
      estimated: weight.estimated || pricingMode === 'band',
      quoteToken,

      expiresAt,
    };
  }

  private blank(request: QuoteRequest): Omit<QuoteOption, 'status' | 'estimate'> {
    return {
      method: request.method,
      sizeClass: null,
      zoneName: null,
      stateName: null,
      feeKobo: 0,
      freeDeliveryApplied: false,
      weightKg: null,
      pricingMode: null,
      estimated: false,
    };
  }


  private notApplicable(request: QuoteRequest, estimate: string): QuoteOption {
    return { ...this.blank(request), status: QuoteStatus.NOT_APPLICABLE, estimate };
  }
}