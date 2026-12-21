import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsInt, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

export class EstimateElectricityDto {
  @ApiPropertyOptional({ example: 20, description: 'Montant de courant à acheter, en dollars (Enka vend en $)' })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(100_000)
  amountUsd?: number;

  @ApiPropertyOptional({ example: 57000, description: 'Anciennes versions de l’app : montant en FC, converti au taux Enka' })
  @IsOptional()
  @IsInt()
  @Min(1)
  amountCdf?: number;
}

export class CreateElectricityOrderDto extends EstimateElectricityDto {
  @ApiProperty({ example: '01234567890', description: 'Numéro du compteur prépayé' })
  @IsString()
  @MaxLength(40)
  meterNumber!: string;

  @ApiProperty({ example: 'Jean Mukendi', description: 'Nom du titulaire du compteur' })
  @IsString()
  @MaxLength(120)
  holderName!: string;

  @ApiProperty({ example: '0812345678', description: 'Téléphone qui reçoit le code par SMS' })
  @IsString()
  @MaxLength(30)
  phone!: string;

  @ApiPropertyOptional({ enum: ['CDF', 'USD'], description: 'Monnaie de paiement : CDF (portefeuille ou Mobile Money) ou USD (Mobile Money en $)' })
  @IsOptional()
  @IsIn(['CDF', 'USD'])
  payCurrency?: 'CDF' | 'USD';

  @ApiPropertyOptional({ example: 'beni', description: 'Ville du compteur (zone SENGA) : la commande va aux agents de cette ville' })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  city?: string;
}

/** Corps envoyé par admin-service (agent identifié par le JWT staff). */
export class ElectricityAgentActionDto {
  @ApiProperty() @IsString() agentId!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() agentName?: string;
  @ApiPropertyOptional({ description: 'Réglages : traiter une commande prise par un autre agent' })
  @IsOptional()
  @IsBoolean()
  override?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) rechargeCode?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(500) receiptPhotoUrl?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(300) reason?: string;
  @ApiPropertyOptional({ description: 'Origine du code : COUNTER (guichet) ou RESELLER (portail revendeur SENGA)' })
  @IsOptional()
  @IsIn(['COUNTER', 'RESELLER'])
  source?: 'COUNTER' | 'RESELLER';
  @ApiPropertyOptional({ description: 'Chat : texte du message' }) @IsOptional() @IsString() @MaxLength(1000) text?: string;
  @ApiPropertyOptional({ description: 'Chat : photo jointe' }) @IsOptional() @IsString() @MaxLength(500) photoUrl?: string;
  @ApiPropertyOptional({ description: 'Transfert : agent qui reçoit la commande' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  toAgentId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) toAgentName?: string;
}

/** Message du client dans le chat de sa commande de courant. */
export class ElectricityChatMessageDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) text?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(500) photoUrl?: string;
}

/** Achat de crédit revendeur / correction du solde SENGA chez Enka (envoyé par admin-service). */
export class ElectricityVendorMoveDto {
  @ApiProperty() @IsInt() amountCdf!: number;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(500) note?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(500) receiptUrl?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(64) requestId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(64) actorUserId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) actorName?: string;
}
