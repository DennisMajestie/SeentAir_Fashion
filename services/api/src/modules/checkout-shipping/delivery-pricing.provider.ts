import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { DeliveryPricing } from '../logistics/entities/delivery-pricing.entity';

export const DELIVERY_PRICING_PROVIDER = 'DELIVERY_PRICING_PROVIDER';

export interface DeliveryPricingRef {
  baseFee: number;
  pricePerKg: number;
}

/**
 * The weight-part of a dispatch quote. Kept behind an interface so checkout
 * pricing can be tested without a database and so the rate table can later be
 * backed by a live courier without touching the quote service.
 */
export interface DeliveryPricingProvider {
  findByZone(zone: string): Promise<DeliveryPricingRef | null>;
}

@Injectable()
export class DatabaseDeliveryPricingProvider implements DeliveryPricingProvider {
  constructor(
    @InjectRepository(DeliveryPricing)
    private readonly pricing: Repository<DeliveryPricing>,
  ) {}

  async findByZone(zone: string): Promise<DeliveryPricingRef | null> {
    const row = await this.pricing.findOne({ where: { zone } });
    if (!row) return null;
    return { baseFee: Number(row.baseFee), pricePerKg: Number(row.pricePerKg) };
  }
}

/** Test double: no weight rates configured, so quotes use the size-band fallback. */
export function emptyDeliveryPricingProvider(): DeliveryPricingProvider {
  return { findByZone: async () => null };
}
