import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { ProductVariant } from '../catalogue/entities/product-variant.entity';
import { DEFAULT_SIZE_CLASS, ProductSizeClass, toSizeClass } from './shipping-size-class';

/** Fallback mass per unit when a variant has no measured weight yet. */
export const ESTIMATED_WEIGHT_GRAMS: Record<ProductSizeClass, number> = {
  [ProductSizeClass.LIGHT]: 500,
  [ProductSizeClass.MEDIUM]: 1_000,
  [ProductSizeClass.HEAVY]: 2_500,
};

export interface BasketWeightLine {
  variantId?: string | null;
  sizeClass?: string | null;
  quantity: number;
}

export interface BasketWeight {
  /** Total mass of the basket, in grams. */
  grams: number;
  /** True when at least one line falls back to a size-class estimate. */
  estimated: boolean;
}

export const BASKET_WEIGHT_RESOLVER = 'BASKET_WEIGHT_RESOLVER';

/** Resolves what a basket actually weighs, from the catalogue rather than the browser. */
export interface BasketWeightResolver {
  resolve(lines: BasketWeightLine[]): Promise<BasketWeight>;
}

@Injectable()
export class ProductCatalogueWeightResolver implements BasketWeightResolver {
  constructor(
    @InjectRepository(ProductVariant)
    private readonly variants: Repository<ProductVariant>,
  ) {}

  async resolve(lines: BasketWeightLine[]): Promise<BasketWeight> {
    const ids = [...new Set((lines ?? []).map((l) => l?.variantId).filter((v): v is string => !!v))];
    const rows = ids.length
      ? await this.variants.find({ where: { id: In(ids) }, relations: { product: true } })
      : [];
    const byId = new Map(rows.map((row) => [row.id, row]));

    let grams = 0;
    let estimated = false;
    for (const line of lines ?? []) {
      const quantity = Math.max(0, Math.trunc(line?.quantity ?? 0));
      if (quantity === 0) continue;
      const row = line?.variantId ? byId.get(line.variantId) : undefined;
      if (row && Number(row.weightGrams) > 0) {
        grams += Number(row.weightGrams) * quantity;
        continue;
      }
      const band = row
        ? toSizeClass(row.product?.sizeClass)
        : line?.sizeClass
          ? toSizeClass(line.sizeClass)
          : DEFAULT_SIZE_CLASS;
      grams += ESTIMATED_WEIGHT_GRAMS[band] * quantity;
      estimated = true;
    }
    return { grams: Math.round(grams * 100) / 100, estimated };
  }
}

/** Test double that uses only the caller's hints. */
export function estimatedWeightResolver(): BasketWeightResolver {
  return {
    resolve: async (lines) => {
      let grams = 0;
      for (const line of lines ?? []) {
        const quantity = Math.max(0, Math.trunc(line?.quantity ?? 0));
        grams += ESTIMATED_WEIGHT_GRAMS[toSizeClass(line?.sizeClass)] * quantity;
      }
      return { grams, estimated: true };
    },
  };
}
