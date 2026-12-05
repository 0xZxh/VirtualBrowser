import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards
} from '@nestjs/common'
import { AuthGuard } from '../auth/auth.service'
import { Roles } from '../common/roles.decorator'
import { RolesGuard } from '../common/roles.guard'
import { UserRecord } from '../users/user.types'
import { BrowserEnvironmentItem } from './environment.types'
import { EnvironmentsService } from './environments.service'

@Controller('api/environments')
@UseGuards(AuthGuard)
export class EnvironmentsController {
  constructor(private environmentsService: EnvironmentsService) {}

  @Get()
  async list(
    @Req() req: { user: UserRecord },
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('group') group?: string,
    @Query('q') q?: string,
    @Query('qField') qField?: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: string,
    @Query('shopId') shopId?: string,
    @Query('ownerId') ownerId?: string,
    @Query('view') view?: string,
    @Query('beforeId') beforeId?: string,
    @Query('disabled') disabled?: string
  ) {
    // Always return paginated shape for list UI; defaults page=1 limit=20
    // view=summary：列表摘要（无 cookie）；缺省完整 payload，兼容旧客户端
    const data = await this.environmentsService.listPage(req.user, {
      page: page != null && page !== '' ? Number(page) : 1,
      limit: limit != null && limit !== '' ? Number(limit) : 20,
      group,
      q,
      qField,
      sortBy,
      sortOrder,
      shopId,
      ownerId,
      view,
      beforeId,
      disabled
    })
    return { code: 0, data }
  }

  /** 批量门店 ID 重复检测（轻量 count），供列表页一次请求 */
  @Get('shop-id-duplicates')
  async shopIdDuplicates(
    @Req() req: { user: UserRecord },
    @Query('shopIds') shopIds?: string
  ) {
    const list = String(shopIds || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
    const data = await this.environmentsService.listDuplicateShopIds(req.user, list)
    return { code: 0, data }
  }

  @Get('assign-options')
  @UseGuards(RolesGuard)
  @Roles('admin')
  async assignOptions(
    @Req() req: { user: UserRecord },
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('q') q?: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: string,
    @Query('targetUserId') targetUserId?: string
  ) {
    const data = await this.environmentsService.listAssignOptions(req.user, {
      page: page != null && page !== '' ? Number(page) : 1,
      limit: limit != null && limit !== '' ? Number(limit) : 20,
      q,
      sortBy,
      sortOrder,
      targetUserId
    })
    return { code: 0, data }
  }

  /** Distinct homepage URLs for H5 create combo — must stay before :envId */
  @Get('homepage-options')
  async homepageOptions(@Req() req: { user: UserRecord }) {
    const data = await this.environmentsService.listHomepageOptions(req.user)
    return { code: 0, data }
  }

  /** Same-tenant users for member multi-select — must stay before :envId */
  @Get('member-options')
  async memberOptions(@Req() req: { user: UserRecord }) {
    const data = await this.environmentsService.listMemberOptions(req.user)
    return { code: 0, data }
  }

  @Get(':envId')
  async getOne(@Param('envId') envId: string, @Req() req: { user: UserRecord }) {
    const data = await this.environmentsService.getOne(req.user, envId)
    return { code: 0, data }
  }

  @Post()
  @UseGuards(RolesGuard)
  @Roles('admin', 'operator')
  async create(@Req() req: { user: UserRecord }, @Body() body: BrowserEnvironmentItem) {
    const data = await this.environmentsService.create(req.user, body || {})
    return { code: 0, data }
  }

  @Post('batch')
  @UseGuards(RolesGuard)
  @Roles('admin', 'operator')
  async createBatch(
    @Req() req: { user: UserRecord },
    @Body() body: { items?: BrowserEnvironmentItem[] }
  ) {
    const data = await this.environmentsService.createBatch(req.user, body?.items || [])
    return { code: 0, data }
  }

  @Post('batch-group')
  @UseGuards(RolesGuard)
  @Roles('admin', 'operator')
  async updateGroupBatch(
    @Req() req: { user: UserRecord },
    @Body() body: { ids?: Array<string | number>; group?: string }
  ) {
    const data = await this.environmentsService.updateGroupBatch(
      req.user,
      body?.ids || [],
      body?.group || ''
    )
    return { code: 0, data }
  }

  @Delete('batch')
  @UseGuards(RolesGuard)
  @Roles('admin')
  async removeBatch(
    @Req() req: { user: UserRecord },
    @Body() body: { ids?: Array<string | number> }
  ) {
    const data = await this.environmentsService.removeBatch(req.user, body?.ids || [])
    return { code: 0, data }
  }

  @Put(':envId')
  @UseGuards(RolesGuard)
  @Roles('admin', 'operator')
  async update(
    @Param('envId') envId: string,
    @Req() req: { user: UserRecord },
    @Body() body: BrowserEnvironmentItem
  ) {
    const data = await this.environmentsService.update(req.user, envId, body || {})
    return { code: 0, data }
  }

  @Put(':envId/members')
  @UseGuards(RolesGuard)
  @Roles('admin', 'operator')
  async updateMembers(
    @Param('envId') envId: string,
    @Req() req: { user: UserRecord },
    @Body() body: { memberIds?: string[] }
  ) {
    const data = await this.environmentsService.updateMembers(
      req.user,
      envId,
      body?.memberIds
    )
    return { code: 0, data }
  }

  @Get(':envId/site-snapshot')
  async getSiteSnapshot(@Param('envId') envId: string, @Req() req: { user: UserRecord }) {
    const data = await this.environmentsService.getSiteSnapshot(req.user, envId)
    return { code: 0, data }
  }

  @Put(':envId/site-snapshot')
  @UseGuards(RolesGuard)
  @Roles('admin', 'operator')
  async putSiteSnapshot(
    @Param('envId') envId: string,
    @Req() req: { user: UserRecord },
    @Body()
    body: {
      jddj?: Record<string, unknown>
      siteSnapshot?: Record<string, unknown>
    }
  ) {
    const data = await this.environmentsService.updateSiteSnapshot(req.user, envId, body || {})
    return { code: 0, data }
  }

  @Delete(':envId')
  @UseGuards(RolesGuard)
  @Roles('admin')
  async remove(@Param('envId') envId: string, @Req() req: { user: UserRecord }) {
    await this.environmentsService.remove(req.user, envId)
    return { code: 0, message: '环境已删除' }
  }

  @Post('import')
  @UseGuards(RolesGuard)
  @Roles('admin')
  async importLegacy(
    @Req() req: { user: UserRecord },
    @Body() body: { items?: BrowserEnvironmentItem[] }
  ) {
    const data = await this.environmentsService.importLegacy(req.user, body?.items || [])
    return { code: 0, data }
  }
}
