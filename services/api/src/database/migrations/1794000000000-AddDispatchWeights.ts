import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Weight-based dispatch pricing.
 *
 * A variant now carries its measured mass in grams, and each quote records the
 * basket mass together with the rule that produced its fee. Bulk orders can
 * therefore be priced by `baseFee + pricePerKg × weight` instead of one flat
 * band rate, while older quotes keep the mode they were issued with.
 */
export class AddDispatchWeights1794000000000 implements MigrationInterface {
  name = 'AddDispatchWeights1794000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "product_variants" ADD "weight_grams" numeric(10,2)`);
    await queryRunner.query(`ALTER TABLE "checkout_shipping_quote" ADD "weight_grams" numeric(10,2)`);
    await queryRunner.query(`ALTER TABLE "checkout_shipping_quote" ADD "pricing_mode" varchar`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "checkout_shipping_quote" DROP COLUMN "pricing_mode"`);
    await queryRunner.query(`ALTER TABLE "checkout_shipping_quote" DROP COLUMN "weight_grams"`);
    await queryRunner.query(`ALTER TABLE "product_variants" DROP COLUMN "weight_grams"`);
  }
}
