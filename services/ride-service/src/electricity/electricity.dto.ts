import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator';

export class EstimateElectricityDto {
  @ApiProperty({ example: 20000, description: 'Montant de courant à acheter (FC)' })
  @IsInt()
  @Min(1)
  amountCdf!: number;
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
}
