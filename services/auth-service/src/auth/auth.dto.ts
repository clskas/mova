import { ApiProperty } from '@nestjs/swagger';
import { IsEnum, IsIn, IsNotEmpty, IsOptional, IsString, IsUUID, Length, Matches, ValidateIf } from 'class-validator';
import { UserRole } from '@prisma/client';
import { PARTNER_PORTALS, PartnerPortalId } from './partner-auth.util';

/** Aligné sur PinAuth / LocalPinSetup — jamais de message class-validator anglais. */
const PIN_SIX_DIGITS_FR = 'Le code PIN doit contenir 6 chiffres.';

export class AuthIntentDto {
  @ApiProperty({ required: false, enum: UserRole })
  @IsOptional()
  @IsEnum(UserRole)
  role?: UserRole;

  @ApiProperty({ required: false, enum: PARTNER_PORTALS, description: 'restaurant | rental — portails partenaires uniquement' })
  @IsOptional()
  @IsIn(PARTNER_PORTALS)
  portal?: PartnerPortalId;

  /** Allowlist only: PASSENGER | RESTAURANT | RENTAL_PARTNER. Staff / DRIVER ignored. */
  @ApiProperty({ required: false, enum: ['PASSENGER', 'RESTAURANT', 'RENTAL_PARTNER'] })
  @IsOptional()
  @IsIn(['PASSENGER', 'RESTAURANT', 'RENTAL_PARTNER'])
  intendedRole?: 'PASSENGER' | 'RESTAURANT' | 'RENTAL_PARTNER';
}

export class RequestOtpDto extends AuthIntentDto {
  @ApiProperty({ example: '+243812345678' })
  @IsString({ message: 'Numéro de téléphone requis.' })
  @IsNotEmpty({ message: 'Numéro de téléphone requis.' })
  phone: string;

  /** Android SMS Retriever app signature hash — enables silent OTP autofill. */
  @ApiProperty({ required: false, example: 'FA+9qCX9VSu' })
  @IsOptional()
  @IsString()
  @Length(8, 15)
  androidSmsHash?: string;
}

export class VerifyOtpDto extends AuthIntentDto {
  @ApiProperty({ example: '+243812345678' })
  @IsString({ message: 'Numéro de téléphone requis.' })
  @IsNotEmpty({ message: 'Numéro de téléphone requis.' })
  phone: string;
  @ApiProperty({ example: '123456' })
  @IsString()
  code: string;
}

export class LoginOptionsDto extends AuthIntentDto {
  @ApiProperty({ example: '+243812345678', description: 'Téléphone +243 ou e-mail Google mémorisé' })
  @ValidateIf((o: LoginOptionsDto) => !o.userId)
  @IsString({ message: 'Numéro de téléphone ou e-mail requis.' })
  @IsNotEmpty({ message: 'Numéro de téléphone ou e-mail requis.' })
  phone?: string;

  @ApiProperty({ required: false, description: 'userId du compte (Google sans téléphone)' })
  @IsOptional()
  @IsUUID()
  userId?: string;
}

export class PinLoginDto extends AuthIntentDto {
  @ApiProperty({ example: '+243812345678', description: 'Téléphone +243 ou e-mail Google mémorisé' })
  @ValidateIf((o: PinLoginDto) => !o.userId)
  @IsString({ message: 'Numéro de téléphone ou e-mail requis.' })
  @IsNotEmpty({ message: 'Numéro de téléphone ou e-mail requis.' })
  phone?: string;

  @ApiProperty({ required: false, description: 'userId du compte (Google sans téléphone)' })
  @IsOptional()
  @IsUUID()
  userId?: string;
  @ApiProperty({ example: '847291' })
  @IsString({ message: PIN_SIX_DIGITS_FR })
  @Length(6, 6, { message: PIN_SIX_DIGITS_FR })
  @Matches(/^\d{6}$/, { message: PIN_SIX_DIGITS_FR })
  pin: string;
}

export class GoogleLoginDto extends AuthIntentDto {
  @ApiProperty({ description: 'Google ID token (GIS / google_sign_in)' })
  @IsString()
  idToken: string;
}

export class GoogleVerifyDto extends AuthIntentDto {
  @ApiProperty({ description: 'challengeId renvoyé par POST /auth/google' })
  @IsString()
  challengeId: string;
  @ApiProperty({ example: '123456' })
  @IsString()
  code: string;
}

export class LinkGoogleDto {
  @ApiProperty({ description: 'Google ID token (GIS / google_sign_in)' })
  @IsString()
  idToken: string;
  @ApiProperty({ required: false, example: '123456', description: 'OTP SMS du numéro déjà lié, si demandé' })
  @IsOptional()
  @IsString()
  otpCode?: string;
}

export class AppleLoginDto extends AuthIntentDto {
  @ApiProperty({ description: 'Apple identity token (Sign in with Apple)' })
  @IsString()
  identityToken: string;
  @ApiProperty({ required: false, description: 'Prénom (fourni une seule fois par Apple)' })
  @IsOptional()
  @IsString()
  givenName?: string;
  @ApiProperty({ required: false, description: 'Nom (fourni une seule fois par Apple)' })
  @IsOptional()
  @IsString()
  familyName?: string;
}

export class AppleVerifyDto extends AuthIntentDto {
  @ApiProperty({ description: 'challengeId renvoyé par POST /auth/apple' })
  @IsString()
  challengeId: string;
  @ApiProperty({ example: '123456' })
  @IsString()
  code: string;
}

export class LinkAppleDto {
  @ApiProperty({ description: 'Apple identity token (Sign in with Apple)' })
  @IsString()
  identityToken: string;
  @ApiProperty({ required: false, description: 'Prénom (fourni une seule fois par Apple)' })
  @IsOptional()
  @IsString()
  givenName?: string;
  @ApiProperty({ required: false, description: 'Nom (fourni une seule fois par Apple)' })
  @IsOptional()
  @IsString()
  familyName?: string;
  @ApiProperty({ required: false, example: '123456', description: 'OTP SMS du numéro déjà lié, si demandé' })
  @IsOptional()
  @IsString()
  otpCode?: string;
}

export class LinkPhoneDto {
  @ApiProperty({ example: '+243812345678' })
  @IsString({ message: 'Numéro de téléphone requis.' })
  @IsNotEmpty({ message: 'Numéro de téléphone requis.' })
  phone: string;
  @ApiProperty({ example: '123456' })
  @IsString()
  otpCode: string;
}

export class StaffResendDto {
  @ApiProperty() @IsString() @IsNotEmpty() challengeId: string;
}

export class StaffVerifyDto extends StaffResendDto {
  @ApiProperty({ example: '847291' })
  @IsString()
  @Matches(/^\d{6}$/, { message: 'Le code contient 6 chiffres.' })
  code: string;
}

export class SetupLocalPinDto {
  @ApiProperty({ example: '847291' })
  @IsString({ message: PIN_SIX_DIGITS_FR })
  @Length(6, 6, { message: PIN_SIX_DIGITS_FR })
  @Matches(/^\d{6}$/, { message: PIN_SIX_DIGITS_FR })
  pin: string;
  @ApiProperty({ example: '847291' })
  @IsString({ message: PIN_SIX_DIGITS_FR })
  @Length(6, 6, { message: PIN_SIX_DIGITS_FR })
  @Matches(/^\d{6}$/, { message: PIN_SIX_DIGITS_FR })
  confirmPin: string;
}
