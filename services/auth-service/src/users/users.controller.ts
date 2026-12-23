import { Body, Controller, Delete, Get, Patch, Post, Request, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsEmail, IsIn, IsOptional, IsString, ValidateIf } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { StaffSession, assertStaffFreshLogin } from '../auth/staff-fresh-login.guard';
import { isStaffAuthRole } from '../auth/partner-auth.util';
import { UsersService } from './users.service';
import { ReferralService } from './referral.service';
class UpdateProfileDto {
  @ApiProperty({ required: false }) @IsOptional() @IsString() firstName?: string;
  @ApiProperty({ required: false }) @IsOptional() @IsString() lastName?: string;
  @ApiProperty({ required: false })
  @IsOptional()
  @ValidateIf((_, value) => value != null && value !== '')
  @IsEmail()
  email?: string;
  /** App language: 'fr', 'en', 'sw' or 'ln'. */
  @ApiProperty({ required: false, enum: ['fr', 'en', 'sw', 'ln'] })
  @IsOptional()
  @IsIn(['fr', 'en', 'sw', 'ln'])
  language?: 'fr' | 'en' | 'sw' | 'ln';
  /** Self-declared: 'F', 'M' or '' (not said). Only used for the woman-driver preference. */
  @ApiProperty({ required: false, enum: ['F', 'M', ''] })
  @IsOptional()
  @IsIn(['F', 'M', ''])
  gender?: 'F' | 'M' | '';
}
@ApiTags('users')
@Controller('users')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth()
export class UsersController {
  constructor(private usersService: UsersService, private referral: ReferralService) {}
  @Get('me/referral')
  @ApiOperation({ summary: 'Parrainage : mon code et mes filleuls' })
  myReferral(@Request() req: { user: { id: string } }) {
    return this.referral.mine(req.user.id);
  }
  @Post('me/referral')
  @ApiOperation({ summary: 'Saisir le code de son parrain' })
  applyReferral(@Request() req: { user: { id: string } }, @Body() body: { code?: string }) {
    return this.referral.applyCode(req.user.id, String(body?.code ?? ''));
  }
  @Get('me')
  @ApiOperation({ summary: 'Profil utilisateur' })
  me(@Request() req: { user: { id: string } }) { return this.usersService.findById(req.user.id); }
  @Delete('me')
  @ApiOperation({ summary: 'Supprimer mon compte (données personnelles effacées, compte fermé)' })
  deleteMe(@Request() req: { user: { id: string } }) {
    return this.usersService.deleteOwnAccount(req.user.id);
  }
  @Patch('me')
  @ApiOperation({ summary: 'Mettre à jour profil' })
  async update(@Request() req: { user: StaffSession & { id: string } }, @Body() dto: UpdateProfileDto) {
    // The e-mail receives staff codes: changing it is as sensitive as changing the PIN.
    if (dto.email !== undefined && isStaffAuthRole(req.user.role)) {
      const me = await this.usersService.findById(req.user.id);
      if ((dto.email ?? '').trim().toLowerCase() !== (me.email ?? '').trim().toLowerCase()) {
        assertStaffFreshLogin(req.user);
      }
    }
    return this.usersService.updateProfile(req.user.id, dto);
  }
}
