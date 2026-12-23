import { Body, Controller, HttpCode, HttpStatus, Post, Request, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { AuthService } from './auth.service';
import {
  AppleLoginDto,
  AppleVerifyDto,
  GoogleLoginDto,
  GoogleVerifyDto,
  LinkAppleDto,
  LinkGoogleDto,
  LinkPhoneDto,
  LoginOptionsDto,
  PinLoginDto,
  RequestOtpDto,
  SetupLocalPinDto,
  StaffResendDto,
  StaffVerifyDto,
  VerifyOtpDto,
} from './auth.dto';
import { JwtAuthGuard } from './jwt-auth.guard';
import { StaffFreshLoginGuard } from './staff-fresh-login.guard';

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(private authService: AuthService) {}

  @Post('otp/request')
  @ApiOperation({ summary: 'Demander un code OTP' })
  requestOtp(@Body() dto: RequestOtpDto) {
    return this.authService.requestOtp(
      dto.phone,
      dto.role,
      dto.portal,
      dto.intendedRole,
      dto.androidSmsHash,
    );
  }

  @Post('otp/verify')
  @ApiOperation({ summary: 'Vérifier OTP et obtenir JWT' })
  async verifyOtp(@Body() dto: VerifyOtpDto, @Res({ passthrough: true }) res: Response) {
    const result = await this.authService.verifyOtp(
      dto.phone,
      dto.code,
      dto.role,
      dto.portal,
      dto.intendedRole,
    );
    res.status(result.isNew ? HttpStatus.CREATED : HttpStatus.OK);
    return result;
  }

  @Post('login/options')
  @ApiOperation({ summary: 'Options de connexion (PIN local ou SMS)' })
  loginOptions(@Body() dto: LoginOptionsDto) {
    return this.authService.getLoginOptions(dto.phone, dto.role, dto.portal, dto.intendedRole, dto.userId);
  }

  @Post('pin/login')
  @ApiOperation({ summary: 'Connexion par code PIN local (sans SMS)' })
  pinLogin(@Body() dto: PinLoginDto) {
    return this.authService.loginWithPin(dto.phone, dto.pin, dto.role, dto.portal, dto.intendedRole, dto.userId);
  }

  @Post('staff/verify')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Console admin — second code puis JWT' })
  verifyStaff(@Body() dto: StaffVerifyDto) {
    return this.authService.verifyStaffLogin(dto.challengeId, dto.code);
  }

  @Post('staff/resend')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Console admin — recevoir le second code par e-mail' })
  resendStaff(@Body() dto: StaffResendDto) {
    return this.authService.resendStaffLogin(dto.challengeId);
  }

  @Post('google')
  @ApiOperation({ summary: 'Connexion Google — code e-mail (passager/chauffeur/resto/location) puis JWT + PIN' })
  async loginGoogle(@Body() dto: GoogleLoginDto, @Res({ passthrough: true }) res: Response) {
    const result = await this.authService.loginWithGoogle(dto.idToken, dto.role, dto.portal, dto.intendedRole);
    if ('accessToken' in result) {
      res.status(result.isNew ? HttpStatus.CREATED : HttpStatus.OK);
      return result;
    }
    res.status(HttpStatus.OK);
    return result;
  }

  @Post('google/verify')
  @ApiOperation({ summary: 'Connexion Google — vérifier le code e-mail puis JWT' })
  async verifyGoogle(@Body() dto: GoogleVerifyDto, @Res({ passthrough: true }) res: Response) {
    const result = await this.authService.verifyGoogleOtp(
      dto.challengeId,
      dto.code,
      dto.role,
      dto.portal,
      dto.intendedRole,
    );
    res.status(result.isNew ? HttpStatus.CREATED : HttpStatus.OK);
    return result;
  }

  @Post('link-google')
  @UseGuards(JwtAuthGuard, StaffFreshLoginGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Lier Google au compte courant (JWT + ID token)' })
  linkGoogle(@Request() req: { user: { id: string } }, @Body() dto: LinkGoogleDto) {
    return this.authService.linkGoogle(req.user.id, dto.idToken, dto.otpCode);
  }

  @Post('link-phone')
  @UseGuards(JwtAuthGuard, StaffFreshLoginGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Lier un numéro +243 au compte courant (JWT + OTP)' })
  linkPhone(@Request() req: { user: { id: string } }, @Body() dto: LinkPhoneDto) {
    return this.authService.linkPhone(req.user.id, dto.phone, dto.otpCode);
  }

  @Post('unlink-google')
  @UseGuards(JwtAuthGuard, StaffFreshLoginGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Délier Google (uniquement si un numéro reste)' })
  unlinkGoogle(@Request() req: { user: { id: string } }) {
    return this.authService.unlinkGoogle(req.user.id);
  }

  @Post('apple')
  @ApiOperation({ summary: 'Connexion Apple — code e-mail (si dispo) puis JWT + PIN' })
  async loginApple(@Body() dto: AppleLoginDto, @Res({ passthrough: true }) res: Response) {
    const result = await this.authService.loginWithApple(
      dto.identityToken,
      dto.role,
      dto.portal,
      dto.intendedRole,
      { givenName: dto.givenName, familyName: dto.familyName },
    );
    if ('accessToken' in result) {
      res.status(result.isNew ? HttpStatus.CREATED : HttpStatus.OK);
      return result;
    }
    res.status(HttpStatus.OK);
    return result;
  }

  @Post('apple/verify')
  @ApiOperation({ summary: 'Connexion Apple — vérifier le code e-mail puis JWT' })
  async verifyApple(@Body() dto: AppleVerifyDto, @Res({ passthrough: true }) res: Response) {
    const result = await this.authService.verifyAppleOtp(
      dto.challengeId,
      dto.code,
      dto.role,
      dto.portal,
      dto.intendedRole,
    );
    res.status(result.isNew ? HttpStatus.CREATED : HttpStatus.OK);
    return result;
  }

  @Post('link-apple')
  @UseGuards(JwtAuthGuard, StaffFreshLoginGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Lier Apple au compte courant (JWT + identity token)' })
  linkApple(@Request() req: { user: { id: string } }, @Body() dto: LinkAppleDto) {
    return this.authService.linkApple(req.user.id, dto.identityToken, dto.otpCode, {
      givenName: dto.givenName,
      familyName: dto.familyName,
    });
  }

  @Post('unlink-apple')
  @UseGuards(JwtAuthGuard, StaffFreshLoginGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Délier Apple (uniquement si un numéro ou Google reste)' })
  unlinkApple(@Request() req: { user: { id: string } }) {
    return this.authService.unlinkApple(req.user.id);
  }

  @Post('unlink-phone')
  @UseGuards(JwtAuthGuard, StaffFreshLoginGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Délier le numéro (uniquement si Google ou Apple reste)' })
  unlinkPhone(@Request() req: { user: { id: string } }) {
    return this.authService.unlinkPhone(req.user.id);
  }

  @Post('pin/setup')
  @UseGuards(JwtAuthGuard, StaffFreshLoginGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Configurer ou réinitialiser le code PIN local' })
  setupPin(@Request() req: { user: { id: string } }, @Body() dto: SetupLocalPinDto) {
    return this.authService.setupLocalPin(req.user.id, dto.pin, dto.confirmPin);
  }

  @Post('logout')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Révoquer le JWT courant (denylist jti)' })
  logout(@Request() req: { user: { jti?: string } }) {
    return this.authService.logout(req.user.jti);
  }
}
