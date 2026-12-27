import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsNumber, IsOptional, IsString, MaxLength, Min, ValidateIf } from 'class-validator';

export class UpdateRentalBusinessDto {
  @ApiPropertyOptional() @IsOptional() @IsString() businessName?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() city?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() address?: string;
  @ApiPropertyOptional() @IsOptional() @IsNumber() lat?: number;
  @ApiPropertyOptional() @IsOptional() @IsNumber() lng?: number;
  @ApiPropertyOptional({ description: "Valide et finalise la fiche activité de location (onboarding)" })
  @IsOptional()
  @IsBoolean()
  completeSetup?: boolean;
}

export class UpdateRentalUsdRateDto {
  @ApiProperty({ example: 2350, nullable: true, description: 'FC pour 1 $ (500 à 20 000), ou null pour suivre le taux SENGA' })
  @ValidateIf((o: { rateCdfPerUsd: unknown }) => o.rateCdfPerUsd !== null)
  @IsNumber()
  rateCdfPerUsd!: number | null;
}

export class CreatePartnerVehicleDto {
  @ApiProperty()
  @IsString()
  name!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  make?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  model?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  year?: number;

  @ApiProperty({ example: 'ECONOMY' })
  @IsString()
  category!: string;

  @ApiPropertyOptional({ example: 'MANUAL' })
  @IsOptional()
  @IsString()
  transmission?: string;

  @ApiPropertyOptional({ example: 'Kinshasa' })
  @IsOptional()
  @IsString()
  city?: string;

  @ApiPropertyOptional({ example: 5 })
  @IsOptional()
  @IsInt()
  @Min(1)
  seats?: number;

  @ApiProperty({ example: 85000 })
  @IsInt()
  @Min(1)
  dailyRateCdf!: number;

  @ApiPropertyOptional({ example: 30, description: 'Tarif journalier en dollars (double monnaie activée pour les loueurs).' })
  @IsOptional()
  @IsNumber()
  @Min(0.01)
  dailyRateUsd?: number;

  @ApiPropertyOptional({ example: 12000, description: 'Tarif horaire (FC). Calculé automatiquement si omis.' })
  @IsOptional()
  @IsInt()
  @Min(1)
  hourlyRateCdf?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  depositCdf?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  ownerName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  ownerContactPhone?: string;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  features?: string[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  imageUrl?: string;

  @ApiPropertyOptional({ description: 'Texte de l’annonce (2000 caractères max)' })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @ApiPropertyOptional({ type: [String], description: 'Photos du véhicule (5 max) ; la première est la photo principale' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @IsString({ each: true })
  photoUrls?: string[];
}

export class UploadPartnerVehiclePhotoDto {
  @ApiProperty()
  @IsString()
  imageBase64!: string;

  @ApiPropertyOptional({ example: 'image/jpeg' })
  @IsOptional()
  @IsString()
  mimeType?: string;
}

export class PartnerBookingActionDto {
  @ApiProperty({ enum: ['acknowledge', 'confirm', 'decline', 'start', 'return'] })
  @IsIn(['acknowledge', 'confirm', 'decline', 'start', 'return'])
  action!: 'acknowledge' | 'confirm' | 'decline' | 'start' | 'return';
}

export class PartnerConfirmCashDto {
  @ApiPropertyOptional({
    example: '123456',
    description: 'Deprecated — confirmation cash sans PIN (conservé pour compat clients anciens)',
  })
  @IsOptional()
  @IsString()
  pin?: string;
}

export class PartnerLogisticsDto {
  @ApiProperty({ enum: ['SELF_PASSENGER', 'OWNER_DRIVER'] })
  @IsIn(['SELF_PASSENGER', 'OWNER_DRIVER'])
  logisticsMode!: 'SELF_PASSENGER' | 'OWNER_DRIVER';

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  ownerDriverName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  ownerDriverPhone?: string;
}
