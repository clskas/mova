import { ApiProperty } from '@nestjs/swagger';
import { IsEnum, IsIn, IsInt, IsNumber, IsOptional, IsString, Max, Min } from 'class-validator';
import { PaymentMethod } from '@prisma/client';
export class ProcessPaymentDto {
  @ApiProperty({ enum: PaymentMethod })
  @IsEnum(PaymentMethod)
  method: PaymentMethod;
  @ApiProperty({ required: false, description: 'Requis pour Orange Money, M-Pesa et Airtel Money' })
  @IsOptional()
  @IsString()
  phone?: string;
  /** USD: Mobile Money in dollars, when the admin allows it. Absent = francs. */
  @ApiProperty({ required: false, enum: ['CDF', 'USD'] })
  @IsOptional()
  @IsIn(['CDF', 'USD'])
  currency?: 'CDF' | 'USD';
  /** Dollar amount shown to the customer: only compared with the server's own amount. */
  @ApiProperty({ required: false })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(1_000_000)
  amountUsd?: number;
  /** Ignored — fare always comes from the ride/service record. Kept so old apps do not 400. */
  @ApiProperty({ required: false, deprecated: true })
  @IsOptional()
  @IsInt()
  amountCdf?: number;
}
