import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Req,
  UseGuards
} from '@nestjs/common'
import { AuthGuard } from '../auth/auth.service'
import { UserRecord } from '../users/user.types'
import { EnvironmentsService } from '../environments/environments.service'
import { PasswordVaultService, VaultEntryInput } from './password-vault.service'

@Controller('api/environments')
@UseGuards(AuthGuard)
export class PasswordVaultController {
  constructor(
    private vaultService: PasswordVaultService,
    private environmentsService: EnvironmentsService
  ) {}

  @Get('password-vault/status')
  status() {
    return { code: 0, data: this.vaultService.getStatus() }
  }

  @Get(':envId/password-vault')
  async get(@Param('envId') envId: string, @Req() req: { user: UserRecord }) {
    await this.environmentsService.assertCanAccess(req.user, envId)
    const entries = this.vaultService.getEntries(req.user.tenantId, envId)
    return { code: 0, data: { entries } }
  }

  @Put(':envId/password-vault')
  async put(
    @Param('envId') envId: string,
    @Req() req: { user: UserRecord },
    @Body() body: { entries?: VaultEntryInput[] }
  ) {
    await this.environmentsService.assertCanAccess(req.user, envId)
    const data = this.vaultService.putEntries(req.user, envId, body?.entries || [])
    return { code: 0, data }
  }

  @Patch(':envId/password-vault')
  async patch(
    @Param('envId') envId: string,
    @Req() req: { user: UserRecord },
    @Body() body: VaultEntryInput
  ) {
    await this.environmentsService.assertCanAccess(req.user, envId)
    const data = this.vaultService.patchEntry(req.user, envId, body || {})
    return { code: 0, data }
  }

  @Delete(':envId/password-vault')
  async remove(@Param('envId') envId: string, @Req() req: { user: UserRecord }) {
    await this.environmentsService.assertCanAccess(req.user, envId)
    const data = this.vaultService.clear(req.user, envId)
    return { code: 0, data }
  }

  @Post(':envId/password-vault/rotate')
  async rotate(@Param('envId') envId: string, @Req() req: { user: UserRecord }) {
    await this.environmentsService.assertCanAccess(req.user, envId)
    const data = this.vaultService.rotate(req.user, envId)
    return { code: 0, data }
  }
}
