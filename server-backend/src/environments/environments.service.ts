import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException
} from '@nestjs/common'
import { ENVIRONMENT_REPOSITORY, USER_REPOSITORY } from '../storage/storage.constants'
import { EnvironmentRepository } from '../storage/interfaces/environment.repository'
import { UserRepository } from '../storage/interfaces/user.repository'
import { UserRecord } from '../users/user.types'
import {
  BrowserEnvironmentItem,
  EnvironmentRecord,
  fromBrowserItem,
  isEnvironmentAccessible,
  normalizeMemberIds,
  toBrowserItem,
  toBrowserItemSummary
} from './environment.types'
import {
  applyCreateAutoRefreshDefaults,
  DEFAULT_HOMEPAGE,
  withEnvironmentDefaults
} from '../browser/fingerprint.defaults'
import { addGroup, listGroups, GroupItem } from '../browser/groups.store'
import { normalizeQueryField } from '../storage/group-filter.util'

export const DEFAULT_GROUP_NAME = '默认分组'

@Injectable()
export class EnvironmentsService {
  constructor(
    @Inject(ENVIRONMENT_REPOSITORY) private envRepository: EnvironmentRepository,
    @Inject(USER_REPOSITORY) private userRepository: UserRepository
  ) {}

  isAdmin(user: UserRecord): boolean {
    return user.roles.includes('admin')
  }

  /** Ensure group exists in global catalog; returns canonical name. */
  ensureGroup(name: unknown): GroupItem {
    const next = String(name ?? '').trim() || DEFAULT_GROUP_NAME
    if (next === DEFAULT_GROUP_NAME) {
      return { id: 0, name: DEFAULT_GROUP_NAME }
    }
    const existing = listGroups().find(g => g.name === next)
    if (existing) return existing
    return addGroup(next)
  }

  /** Groups from catalog + names used by user's environments (aggregate counts, no payload). */
  async listGroupsForUser(user: UserRecord): Promise<Array<{ id: number; name: string; count: number }>> {
    const filter = this.isAdmin(user)
      ? { tenantId: user.tenantId }
      : { tenantId: user.tenantId, accessibleBy: user.id }
    const rows = await this.envRepository.countByGroup(filter)
    const counts = new Map<string, number>()
    for (const row of rows) {
      const g = String(row.group || '').trim() || DEFAULT_GROUP_NAME
      counts.set(g, (counts.get(g) || 0) + (Number(row.count) || 0))
    }

    const byName = new Map<string, { id: number; name: string; count: number }>()
    byName.set(DEFAULT_GROUP_NAME, {
      id: 0,
      name: DEFAULT_GROUP_NAME,
      count: counts.get(DEFAULT_GROUP_NAME) || 0
    })

    for (const g of listGroups()) {
      const name = String(g.name || '').trim()
      if (!name) continue
      byName.set(name, {
        id: Number.isFinite(g.id) ? g.id : byName.size + 1,
        name,
        count: counts.get(name) || 0
      })
    }

    for (const [name, count] of counts) {
      if (!byName.has(name)) {
        byName.set(name, { id: byName.size + 1000, name, count })
      }
    }

    return Array.from(byName.values()).sort((a, b) => {
      if (a.name === DEFAULT_GROUP_NAME) return -1
      if (b.name === DEFAULT_GROUP_NAME) return 1
      return a.name.localeCompare(b.name, 'zh')
    })
  }

  async listForUser(user: UserRecord): Promise<BrowserEnvironmentItem[]> {
    const records = this.isAdmin(user)
      ? await this.envRepository.findByTenant(user.tenantId)
      : await this.envRepository.findPage(
          { tenantId: user.tenantId, accessibleBy: user.id },
          { skip: 0, limit: 10000, sortBy: 'id', sortOrder: 'asc' }
        )
    return records.map(toBrowserItem)
  }

  /** Lightweight distinct homepage URLs for H5/create combos (no payload). */
  async listHomepageOptions(user: UserRecord): Promise<{ items: string[] }> {
    const filter = this.isAdmin(user)
      ? { tenantId: user.tenantId }
      : { tenantId: user.tenantId, accessibleBy: user.id }
    const fromDb = await this.envRepository.listDistinctHomepages(filter)
    const set = new Set<string>([DEFAULT_HOMEPAGE])
    for (const u of fromDb) {
      const s = String(u || '').trim()
      if (s) set.add(s)
    }
    const items = Array.from(set).sort((a, b) => {
      if (a === DEFAULT_HOMEPAGE) return -1
      if (b === DEFAULT_HOMEPAGE) return 1
      return a.localeCompare(b)
    })
    return { items }
  }

  async listPage(
    user: UserRecord,
    query: {
      page?: number
      limit?: number
      group?: string
      q?: string
      qField?: string
      sortBy?: string
      sortOrder?: string
      shopId?: string
      ownerId?: string
      /** summary = 列表摘要（无 cookie）；缺省完整 payload，兼容旧客户端 */
      view?: string
      /** 只返回数字 id 小于该值的环境；旧客户端不传 */
      beforeId?: string
      /** 1/true 只看停用，0/false 排除停用 */
      disabled?: string
    }
  ): Promise<{ items: BrowserEnvironmentItem[]; total: number }> {
    const page = Math.max(1, Number(query.page) || 1)
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 20))
    const group = query.group != null ? String(query.group).trim() : ''
    const q = query.q != null ? String(query.q).trim() : ''
    const qField = normalizeQueryField(query.qField)
    const shopId = query.shopId != null ? String(query.shopId).trim() : ''
    const ownerIdQuery = query.ownerId != null ? String(query.ownerId).trim() : ''
    const sortBy =
      query.sortBy === 'createdAt' || query.sortBy === 'name' || query.sortBy === 'shopId'
        ? query.sortBy
        : 'id'
    const sortOrder = query.sortOrder === 'desc' ? 'desc' : 'asc'
    const summary = String(query.view || '').toLowerCase() === 'summary'
    const beforeId = query.beforeId != null ? String(query.beforeId).trim() : ''
    const disabledRaw = query.disabled != null ? String(query.disabled).trim().toLowerCase() : ''
    const disabled =
      disabledRaw === '1' || disabledRaw === 'true'
        ? true
        : disabledRaw === '0' || disabledRaw === 'false'
          ? false
          : undefined

    const filter = {
      ...(this.isAdmin(user)
        ? {
            tenantId: user.tenantId,
            ...(ownerIdQuery ? { ownerId: ownerIdQuery } : {})
          }
        : { tenantId: user.tenantId, accessibleBy: user.id }),
      ...(group ? { group } : {}),
      ...(q ? { q, qField } : {}),
      ...(shopId ? { shopId } : {}),
      ...(beforeId ? { beforeId } : {}),
      ...(disabled === undefined ? {} : { disabled })
    }

    const [records, total] = await Promise.all([
      this.envRepository.findPage(filter, {
        skip: (page - 1) * limit,
        limit,
        sortBy,
        sortOrder
      }),
      this.envRepository.count(filter)
    ])

    const userIds = new Set<string>()
    for (const record of records) {
      const oid = String(record.ownerId || '').trim()
      if (oid) userIds.add(oid)
      for (const mid of normalizeMemberIds(record.memberIds)) {
        userIds.add(mid)
      }
    }
    const userEntries = await Promise.all(
      [...userIds].map(async id => {
        const u = await this.userRepository.findById(id)
        return [id, u] as const
      })
    )
    const userMap = new Map(
      userEntries.filter(([, u]) => u != null) as Array<[string, UserRecord]>
    )

    const items = records.map(record => {
      const item = summary ? toBrowserItemSummary(record) : toBrowserItem(record)
      const owner = userMap.get(String(record.ownerId || ''))
      const memberIdList = [
        ...new Set([
          String(record.ownerId || '').trim(),
          ...normalizeMemberIds(record.memberIds)
        ].filter(Boolean))
      ]
      const members = memberIdList.map(id => {
        const u = userMap.get(id)
        return {
          id,
          username: u?.username ?? '',
          name: u?.name ?? ''
        }
      })
      return {
        ...item,
        memberIds: normalizeMemberIds(record.memberIds),
        ownerUsername: owner?.username ?? '',
        ownerName: owner?.name ?? '',
        members
      }
    })

    return { items, total }
  }

  /**
   * 批量判断门店 ID 是否在库内重复（count > 1）。一次 HTTP、轻量 count。
   */
  async listDuplicateShopIds(
    user: UserRecord,
    shopIds: string[]
  ): Promise<{ duplicates: Record<string, boolean> }> {
    const unique = [
      ...new Set(
        (shopIds || [])
          .map(s => String(s || '').trim())
          .filter(Boolean)
      )
    ].slice(0, 100)
    const duplicates: Record<string, boolean> = {}
    if (!unique.length) return { duplicates }

    const baseFilter = this.isAdmin(user)
      ? { tenantId: user.tenantId }
      : { tenantId: user.tenantId, accessibleBy: user.id }

    await Promise.all(
      unique.map(async sid => {
        const c = await this.envRepository.count({ ...baseFilter, shopId: sid })
        if (c > 1) duplicates[sid] = true
      })
    )
    return { duplicates }
  }

  /**
   * Lightweight paginated list for admin assign-browsers dialog
   * (no fingerprint/cookie payload). Default sort: createdAt desc.
   */
  async listAssignOptions(
    user: UserRecord,
    query: {
      page?: number
      limit?: number
      q?: string
      sortBy?: string
      sortOrder?: string
      targetUserId?: string
    } = {}
  ): Promise<{
    items: Array<{
      id: string | number
      name: string
      group: string
      ownerId: string
      createdAt: string
    }>
    total: number
    assignedIds: string[]
  }> {
    if (!this.isAdmin(user)) {
      throw new ForbiddenException({ code: 403, message: '仅管理员可获取分配选项' })
    }
    const page = Math.max(1, Number(query.page) || 1)
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 20))
    const q = query.q != null ? String(query.q).trim() : ''
    const sortBy = query.sortBy === 'id' ? 'id' : 'createdAt'
    const sortOrder = query.sortOrder === 'asc' ? 'asc' : 'desc'
    const targetUserId =
      query.targetUserId != null && String(query.targetUserId).trim()
        ? String(query.targetUserId).trim()
        : ''

    const filter = {
      tenantId: user.tenantId,
      ...(q ? { q } : {})
    }

    const [records, total, owned] = await Promise.all([
      this.envRepository.findPage(filter, {
        skip: (page - 1) * limit,
        limit,
        sortBy,
        sortOrder
      }),
      this.envRepository.count(filter),
      targetUserId ? this.envRepository.findByOwner(targetUserId) : Promise.resolve([])
    ])

    const assignedIds = (owned || [])
      .filter(r => r.tenantId === user.tenantId)
      .map(r => String(r.envId))

    const items = records.map(r => {
      const numericId = Number(r.envId)
      return {
        id: Number.isFinite(numericId) ? numericId : r.envId,
        name: r.name,
        group: r.group,
        ownerId: r.ownerId,
        createdAt: r.createdAt
      }
    })

    return { items, total, assignedIds }
  }

  async getOne(user: UserRecord, envId: string): Promise<BrowserEnvironmentItem> {
    const record = await this.assertCanAccess(user, envId)
    return toBrowserItem(record)
  }

  async assertCanAccess(user: UserRecord, envId: string): Promise<EnvironmentRecord> {
    const record = await this.envRepository.findByEnvIdAndTenant(envId, user.tenantId)
    if (!record) {
      throw new NotFoundException({ code: 404, message: '环境不存在', envId })
    }

    if (this.isAdmin(user)) {
      return record
    }

    if (!isEnvironmentAccessible(record, user.id)) {
      throw new ForbiddenException({ code: 403, message: '无权访问该环境', envId })
    }

    return record
  }

  /** Same-tenant users for member multi-select (no secrets). */
  async listMemberOptions(
    user: UserRecord
  ): Promise<Array<{ id: string; username: string; name: string }>> {
    const all = await this.userRepository.findAll()
    return all
      .filter(u => u.tenantId === user.tenantId && !u.disabled)
      .map(u => ({
        id: u.id,
        username: u.username,
        name: u.name
      }))
      .sort((a, b) => a.username.localeCompare(b.username, 'zh'))
  }

  /**
   * Set extra memberIds. Admin: any env in tenant. Owner: only own envs.
   * Owner always retains access even if not listed in memberIds.
   */
  async updateMembers(
    user: UserRecord,
    envId: string,
    memberIdsRaw: unknown
  ): Promise<BrowserEnvironmentItem> {
    const record = await this.envRepository.findByEnvIdAndTenant(envId, user.tenantId)
    if (!record) {
      throw new NotFoundException({ code: 404, message: '环境不存在', envId })
    }

    const canAssign =
      this.isAdmin(user) || (!this.isAdmin(user) && record.ownerId === user.id)
    if (!canAssign) {
      throw new ForbiddenException({ code: 403, message: '无权分配该环境成员', envId })
    }

    let memberIds = normalizeMemberIds(memberIdsRaw)
    // Owner access is via ownerId; keep them out of memberIds to avoid duplication noise
    memberIds = memberIds.filter(id => id !== record.ownerId)

    const tenantUsers = await this.userRepository.findAll()
    const byId = new Map(tenantUsers.map(u => [u.id, u]))
    for (const id of memberIds) {
      const u = byId.get(id)
      if (!u || u.tenantId !== user.tenantId) {
        throw new BadRequestException({ code: 400, message: `无效成员: ${id}` })
      }
      if (u.disabled) {
        throw new BadRequestException({ code: 400, message: `成员已禁用: ${u.username}` })
      }
    }

    const updated = await this.envRepository.update(envId, { memberIds })
    if (!updated) {
      throw new NotFoundException({ code: 404, message: '环境不存在', envId })
    }

    const item = toBrowserItem(updated)
    const memberIdList = [
      ...new Set([updated.ownerId, ...normalizeMemberIds(updated.memberIds)].filter(Boolean))
    ]
    const members = await Promise.all(
      memberIdList.map(async id => {
        const u = await this.userRepository.findById(id)
        return {
          id,
          username: u?.username ?? '',
          name: u?.name ?? ''
        }
      })
    )
    return {
      ...item,
      memberIds: normalizeMemberIds(updated.memberIds),
      members
    }
  }

  private async nextEnvId(tenantId: string): Promise<string> {
    const max = await this.envRepository.getMaxEnvId(tenantId)
    return String(max + 1)
  }

  async create(user: UserRecord, item: BrowserEnvironmentItem): Promise<BrowserEnvironmentItem> {
    const envId = await this.nextEnvId(user.tenantId)
    return this.createWithEnvId(user, item, envId)
  }

  private async createWithEnvId(
    user: UserRecord,
    item: BrowserEnvironmentItem,
    envId: string
  ): Promise<BrowserEnvironmentItem> {
    const prepared = applyCreateAutoRefreshDefaults(
      withEnvironmentDefaults(item || {}) as Record<string, unknown>
    ) as ReturnType<typeof withEnvironmentDefaults>
    const groupItem = this.ensureGroup(prepared.group)
    prepared.group = groupItem.name
    const record = fromBrowserItem(
      {
        ...prepared,
        id: Number(envId),
        memberIds: []
      },
      user.id,
      user.tenantId,
      envId
    )
    if (!record.name) {
      record.name = envId
    }
    const created = await this.envRepository.create(record)
    return toBrowserItem(created)
  }

  async update(
    user: UserRecord,
    envId: string,
    item: BrowserEnvironmentItem
  ): Promise<BrowserEnvironmentItem> {
    const current = await this.assertCanAccess(user, envId)

    if (!this.isAdmin(user) && current.ownerId !== user.id) {
      throw new ForbiddenException({ code: 403, message: '无权修改该环境', envId })
    }

    // 局部更新：与当前环境合并，避免只传 os/ua 时把 name/group 冲成 id/空串
    const currentItem = toBrowserItem(current)
    const nextGroup =
      item.group != null ? this.ensureGroup(item.group).name : currentItem.group
    const next = fromBrowserItem(
      {
        ...currentItem,
        ...item,
        id: item.id ?? envId,
        name: item.name != null && item.name !== '' ? item.name : currentItem.name,
        group: nextGroup
      },
      current.ownerId,
      current.tenantId,
      envId
    )
    next.createdAt = current.createdAt

    const updated = await this.envRepository.update(envId, {
      name: next.name,
      group: next.group,
      payload: next.payload,
      ownerId: next.ownerId,
      memberIds: current.memberIds
    })

    if (!updated) {
      throw new NotFoundException({ code: 404, message: '环境不存在', envId })
    }

    return toBrowserItem(updated)
  }

  /**
   * Merge siteSnapshot.jddj (or full siteSnapshot patch) into environment payload.
   * Body: { jddj?: object, siteSnapshot?: object }
   */
  async updateSiteSnapshot(
    user: UserRecord,
    envId: string,
    body: { jddj?: Record<string, unknown>; siteSnapshot?: Record<string, unknown> }
  ): Promise<BrowserEnvironmentItem> {
    const current = await this.assertCanAccess(user, envId)

    if (!this.isAdmin(user) && current.ownerId !== user.id) {
      throw new ForbiddenException({ code: 403, message: '无权修改该环境', envId })
    }

    const currentItem = toBrowserItem(current)
    const prevSnap =
      currentItem.siteSnapshot && typeof currentItem.siteSnapshot === 'object'
        ? { ...(currentItem.siteSnapshot as Record<string, unknown>) }
        : {}

    let nextSnap: Record<string, unknown> = { ...prevSnap }
    if (body && body.siteSnapshot && typeof body.siteSnapshot === 'object') {
      nextSnap = { ...nextSnap, ...body.siteSnapshot }
    }
    if (body && body.jddj && typeof body.jddj === 'object') {
      const prevJddj =
        nextSnap.jddj && typeof nextSnap.jddj === 'object'
          ? { ...(nextSnap.jddj as Record<string, unknown>) }
          : {}
      nextSnap.jddj = { ...prevJddj, ...body.jddj }
    }

    return this.update(user, envId, {
      ...currentItem,
      siteSnapshot: nextSnap
    })
  }

  async getSiteSnapshot(
    user: UserRecord,
    envId: string
  ): Promise<{ siteSnapshot: Record<string, unknown> }> {
    const item = await this.getOne(user, envId)
    const snap =
      item.siteSnapshot && typeof item.siteSnapshot === 'object'
        ? (item.siteSnapshot as Record<string, unknown>)
        : {}
    return { siteSnapshot: snap }
  }

  async remove(user: UserRecord, envId: string): Promise<void> {
    await this.assertCanAccess(user, envId)
    const ok = await this.envRepository.delete(envId)
    if (!ok) {
      throw new NotFoundException({ code: 404, message: '环境不存在', envId })
    }
  }

  async createBatch(
    user: UserRecord,
    items: BrowserEnvironmentItem[]
  ): Promise<{ created: BrowserEnvironmentItem[] }> {
    const list = items || []
    if (!list.length) return { created: [] }
    const CONCURRENCY = 5
    let nextId = (await this.envRepository.getMaxEnvId(user.tenantId)) + 1
    const idQueue = list.map(() => String(nextId++))
    const created: BrowserEnvironmentItem[] = new Array(list.length)
    let cursor = 0

    const worker = async () => {
      while (cursor < list.length) {
        const idx = cursor++
        const envId = idQueue[idx]
        created[idx] = await this.createWithEnvId(user, list[idx] || {}, envId)
      }
    }

    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, list.length) }, () => worker())
    )
    return { created: created.filter(Boolean) }
  }

  async removeBatch(
    user: UserRecord,
    ids: Array<string | number>
  ): Promise<{ deleted: string[]; failed: Array<{ id: string; message: string }> }> {
    const deleted: string[] = []
    const failed: Array<{ id: string; message: string }> = []
    for (const raw of ids || []) {
      const id = String(raw ?? '').trim()
      if (!id) {
        failed.push({ id: String(raw), message: '无效 id' })
        continue
      }
      try {
        await this.remove(user, id)
        deleted.push(id)
      } catch (err) {
        const message =
          err && typeof err === 'object' && 'message' in err
            ? String((err as { message?: unknown }).message || err)
            : String(err)
        failed.push({ id, message })
      }
    }
    return { deleted, failed }
  }

  async updateGroupBatch(
    user: UserRecord,
    ids: Array<string | number>,
    group: string
  ): Promise<{ updated: BrowserEnvironmentItem[]; failed: Array<{ id: string; message: string }> }> {
    const nextGroup = this.ensureGroup(group).name
    const updated: BrowserEnvironmentItem[] = []
    const failed: Array<{ id: string; message: string }> = []
    for (const raw of ids || []) {
      const id = String(raw ?? '').trim()
      if (!id) {
        failed.push({ id: String(raw), message: '无效 id' })
        continue
      }
      try {
        const current = await this.assertCanAccess(user, id)
        const item = toBrowserItem(current)
        item.group = nextGroup
        updated.push(await this.update(user, id, item))
      } catch (err) {
        const message =
          err && typeof err === 'object' && 'message' in err
            ? String((err as { message?: unknown }).message || err)
            : String(err)
        failed.push({ id, message })
      }
    }
    return { updated, failed }
  }

  /** admin 一次性导入 legacy browser-list（跳过已存在 envId） */
  async importLegacy(
    user: UserRecord,
    items: BrowserEnvironmentItem[]
  ): Promise<{ imported: number; skipped: number }> {
    if (!this.isAdmin(user)) {
      throw new ForbiddenException({ code: 403, message: '仅 admin 可导入环境' })
    }

    let imported = 0
    let skipped = 0

    for (const item of items || []) {
      const envId = String(item.id ?? '').trim()
      if (!envId) {
        skipped++
        continue
      }

      const existing = await this.envRepository.findByEnvIdAndTenant(envId, user.tenantId)
      if (existing) {
        skipped++
        continue
      }

      const prepared = applyCreateAutoRefreshDefaults({
        ...(item as Record<string, unknown>)
      }) as BrowserEnvironmentItem
      const record = fromBrowserItem(
        { ...prepared, id: envId, memberIds: [] },
        user.id,
        user.tenantId,
        envId
      )
      if (!record.name) {
        record.name = envId
      }
      await this.envRepository.create(record)
      imported++
    }

    return { imported, skipped }
  }
}
