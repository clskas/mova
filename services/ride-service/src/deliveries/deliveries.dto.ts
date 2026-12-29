import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsArray, IsBoolean, IsEnum, IsIn, IsNumber, IsOptional, IsString, IsUUID, Max, Min, ValidateNested } from 'class-validator';
import { DeliveryStatus, WeightCategory } from '@prisma/client';

export class CreateParcelDeliveryDto {
  @ApiProperty({ description: 'Latitude GPS enlèvement (Kinshasa)' }) @IsNumber() pickupLat: number;
  @ApiProperty({ description: 'Longitude GPS enlèvement (Kinshasa)' }) @IsNumber() pickupLng: number;
  @ApiProperty() @IsString() pickupAddress: string;
  @ApiProperty({ description: 'Latitude GPS livraison (Kinshasa)' }) @IsNumber() dropoffLat: number;
  @ApiProperty({ description: 'Longitude GPS livraison (Kinshasa)' }) @IsNumber() dropoffLng: number;
  @ApiProperty() @IsString() dropoffAddress: string;
  @ApiProperty({ required: false, description: 'URL photo du colis (Cloudinary ou chemin local)' })
  @IsOptional()
  @IsString()
  photoUrl?: string;
  @ApiProperty({ enum: WeightCategory }) @IsEnum(WeightCategory) weightCategory: WeightCategory;
  @ApiProperty({ required: false, description: 'Poids approximatif en kg' })
  @IsOptional()
  @IsNumber()
  @Min(0.1)
  @Max(3000)
  weightKg?: number;
  @ApiProperty({
    required: false,
    enum: ['MOTO_TAXI', 'STANDARD', 'TRIPOTEUR', 'UTILITAIRE', 'CAMION'],
    description: 'Véhicule choisi par le client (absent = ancien calcul, voiture).',
  })
  @IsOptional()
  @IsIn(['MOTO_TAXI', 'STANDARD', 'TRIPOTEUR', 'UTILITAIRE', 'CAMION'])
  vehicleType?: string;
  @ApiProperty({ required: false }) @IsOptional() @IsString() promoCode?: string;
  @ApiProperty({
    required: false,
    description: 'CASH = livraison non garantie. Défaut = prépayé (séquestre obligatoire).',
  })
  @IsOptional()
  @IsString()
  paymentMethod?: string;
}

export class FoodOrderItemDto {
  @ApiProperty() @IsString() name: string;
  @ApiProperty() @IsNumber() @Min(1) quantity: number;
  @ApiProperty() @IsNumber() @Min(0) unitPriceCdf: number;
  @ApiProperty({ required: false }) @IsOptional() @IsString() size?: string;
  @ApiProperty({ required: false, type: [String] }) @IsOptional() @IsArray() @IsString({ each: true }) options?: string[];
  /** Required true when the catalog item has requiresPrescription. */
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  prescriptionAcknowledged?: boolean;
}

export class FoodRestaurantOrderDto {
  @ApiProperty() @IsUUID() restaurantId: string;
  @ApiProperty({ type: [FoodOrderItemDto] })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => FoodOrderItemDto)
  items: FoodOrderItemDto[];
}

export class CreateFoodDeliveryDto {
  @ApiProperty() @IsUUID() restaurantId: string;
  @ApiProperty({ type: [FoodOrderItemDto] })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => FoodOrderItemDto)
  items: FoodOrderItemDto[];
  @ApiProperty() @IsString() deliveryAddress: string;
  @ApiProperty() @IsNumber() deliveryLat: number;
  @ApiProperty() @IsNumber() deliveryLng: number;
  @ApiProperty({ required: false }) @IsOptional() @IsString() promoCode?: string;
  @ApiProperty({ required: false, description: 'CASH = non garantie. Défaut = prépayé.' })
  @IsOptional()
  @IsString()
  paymentMethod?: string;
}

export class CreateFoodMultiDeliveryDto {
  @ApiProperty({ type: [FoodRestaurantOrderDto] })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => FoodRestaurantOrderDto)
  orders: FoodRestaurantOrderDto[];
  @ApiProperty() @IsString() deliveryAddress: string;
  @ApiProperty() @IsNumber() deliveryLat: number;
  @ApiProperty() @IsNumber() deliveryLng: number;
  @ApiProperty({ required: false }) @IsOptional() @IsString() promoCode?: string;
  @ApiProperty({ required: false, description: 'CASH = non garantie. Défaut = prépayé.' })
  @IsOptional()
  @IsString()
  paymentMethod?: string;
}

export class ValidatePromoDto {
  @ApiProperty() @IsString() code: string;
  @ApiProperty({ required: false }) @IsOptional() @IsString() serviceType?: string;
  @ApiProperty({ required: false }) @IsOptional() @IsString() restaurantId?: string;
  @ApiProperty({ required: false }) @IsOptional() @IsString() vehicleId?: string;
  /** Ville SENGA (ex. Kinshasa) — requis pour valider un code plateforme restreint par ville. */
  @ApiProperty({ required: false, example: 'Kinshasa' }) @IsOptional() @IsString() city?: string;
}

export class RateDeliveryDto {
  @ApiProperty({ minimum: 1, maximum: 5 }) @IsNumber() @Min(1) @Max(5) restaurantScore: number;
  @ApiProperty({ required: false, minimum: 1, maximum: 5 }) @IsOptional() @IsNumber() @Min(1) @Max(5) courierScore?: number;
  @ApiProperty({ required: false }) @IsOptional() @IsString() comment?: string;
}

export class AcceptDeliveryDto {
  @ApiPropertyOptional({ description: 'L’application affiche le code de retrait au livreur (versions récentes).' })
  @IsOptional()
  @IsBoolean()
  pickupCode?: boolean;
}

export class UpdateDeliveryStatusDto {
  @ApiProperty({ enum: DeliveryStatus }) @IsEnum(DeliveryStatus) status: DeliveryStatus;
  @ApiPropertyOptional({ description: 'Code PIN destinataire — requis pour marquer DELIVERED (chauffeur)' })
  @IsOptional()
  @IsString()
  deliveryPin?: string;
}
