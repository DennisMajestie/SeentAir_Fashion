import { IsEnum, IsNumber, IsObject, IsOptional, IsString, IsUrl, Min } from 'class-validator';
import { AvailabilityStatus } from '../entities/product-variant.entity';

export class UpdateVariantDto {
  @IsOptional()
  @IsString()
  size?: string;

  @IsOptional()
  @IsString()
  colour?: string;

  /** Measured mass of one unit in grams; null clears a previously measured value. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  weightGrams?: number | null;

  /** Per-colour photo. When unset, the product's primary image is shown instead. */
  @IsOptional()
  @IsUrl({ require_tld: false })
  imageUrl?: string;

  @IsOptional()
  @IsEnum(AvailabilityStatus)
  availabilityStatus?: AvailabilityStatus;

  @IsOptional()
  @IsString()
  fitNote?: string;

  /** Graded pattern dimensions keyed by size. */
  @IsOptional()
  @IsObject()
  patternGeometry?: Record<string, unknown>;

  @IsOptional()
  @IsUrl({ require_tld: false })
  dxfUrl?: string;

  @IsOptional()
  @IsString()
  storageLocation?: string;
}
