import { Injectable } from '@nestjs/common'
import {
  EnvironmentRecord,
  normalizeMemberIds
} from '../../../environments/environment.types'
import {
  EnvironmentGroupCount,
  EnvironmentGroupCountFilter,
  EnvironmentHomepageOptionsFilter,
  EnvironmentListFilter,
  EnvironmentPageOptions,
  EnvironmentRepository
} from '../../interfaces/environment.repository'
import {
  extractJddjPhones,
  extractJddjShopId,
  extractJddjShopName,
  extractJddjSubAccounts,
  matchesEnvironmentQuery,
  matchesGroupFilter
} from '../../group-filter.util'
import { JsonEnvironmentRow, JsonStoreService } from './json-store.service'

@Injectable()
export class JsonEnvironmentRepository implements EnvironmentRepository {
  constructor(private store: JsonStoreService) {}

  async findByTenant(tenantId: string): Promise<EnvironmentRecord[]> {
    return this.store
      .readEnvironments()
      .filter(row => row.tenantId === tenantId)
      .sort((a, b) => a.envId.localeCompare(b.envId, undefined, { numeric: true }))
      .map(row => this.mapRow(row))
  }

  async findByOwner(ownerId: string): Promise<EnvironmentRecord[]> {
    return this.store
      .readEnvironments()
      .filter(row => row.ownerId === ownerId)
      .sort((a, b) => a.envId.localeCompare(b.envId, undefined, { numeric: true }))
      .map(row => this.mapRow(row))
  }

  async findByEnvId(envId: string): Promise<EnvironmentRecord | null> {
    const row = this.store.readEnvironments().find(item => item.envId === envId)
    return row ? this.mapRow(row) : null
  }

  async findByEnvIdAndTenant(envId: string, tenantId: string): Promise<EnvironmentRecord | null> {
    const row = this.store
      .readEnvironments()
      .find(item => item.envId === envId && item.tenantId === tenantId)
    return row ? this.mapRow(row) : null
  }

  async findPage(
    filter: EnvironmentListFilter,
    options: EnvironmentPageOptions
  ): Promise<EnvironmentRecord[]> {
    const skip = Math.max(0, options.skip || 0)
    const limit = Math.max(1, options.limit || 20)
    const sortBy =
      options.sortBy === 'createdAt' || options.sortBy === 'name' || options.sortBy === 'shopId'
        ? options.sortBy
        : 'id'
    const desc = options.sortOrder === 'desc'
    const rows = this.filterRows(filter, sortBy, desc)
    return rows.slice(skip, skip + limit).map(row => this.mapRow(row))
  }

  async count(filter: EnvironmentListFilter): Promise<number> {
    return this.filterRows(filter).length
  }

  async countByGroup(
    filter: EnvironmentGroupCountFilter
  ): Promise<EnvironmentGroupCount[]> {
    const counts = new Map<string, number>()
    for (const row of this.store.readEnvironments()) {
      if (!this.matchesScope(row, filter)) continue
      const g = String(row.group || '').trim()
      counts.set(g, (counts.get(g) || 0) + 1)
    }
    return Array.from(counts.entries()).map(([group, count]) => ({ group, count }))
  }

  async listDistinctHomepages(
    filter: EnvironmentHomepageOptionsFilter
  ): Promise<string[]> {
    const set = new Set<string>()
    for (const row of this.store.readEnvironments()) {
      if (!this.matchesScope(row, filter)) continue
      const mapped = this.mapRow(row)
      const hp = mapped.payload && (mapped.payload as { homepage?: unknown }).homepage
      const val =
        hp && typeof hp === 'object'
          ? String((hp as { value?: unknown }).value || '').trim()
          : typeof hp === 'string'
            ? hp.trim()
            : ''
      if (val) set.add(val)
    }
    return Array.from(set)
  }

  async getMaxEnvId(tenantId: string): Promise<number> {
    return this.store.readEnvironments().reduce((acc, row) => {
      if (row.tenantId !== tenantId) return acc
      const n = parseInt(row.envId, 10)
      return Number.isFinite(n) ? Math.max(acc, n) : acc
    }, 0)
  }

  async create(record: EnvironmentRecord): Promise<EnvironmentRecord> {
    const rows = this.store.readEnvironments()
    rows.push(this.toRow(record))
    this.store.writeEnvironments(rows)
    return record
  }

  async update(envId: string, patch: Partial<EnvironmentRecord>): Promise<EnvironmentRecord | null> {
    const rows = this.store.readEnvironments()
    const idx = rows.findIndex(row => row.envId === envId)
    if (idx < 0) return null

    const current = this.mapRow(rows[idx])
    const next: EnvironmentRecord = {
      ...current,
      ...patch,
      envId: current.envId,
      tenantId: patch.tenantId ?? current.tenantId,
      memberIds:
        patch.memberIds !== undefined
          ? normalizeMemberIds(patch.memberIds)
          : normalizeMemberIds(current.memberIds),
      updatedAt: new Date().toISOString()
    }
    rows[idx] = this.toRow(next)
    this.store.writeEnvironments(rows)
    return next
  }

  async delete(envId: string): Promise<boolean> {
    const rows = this.store.readEnvironments()
    const next = rows.filter(row => row.envId !== envId)
    if (next.length === rows.length) return false
    this.store.writeEnvironments(next)
    return true
  }

  private matchesAccessibleBy(
    row: { ownerId: string; memberIds?: string[] },
    userId: string
  ): boolean {
    if (row.ownerId === userId) return true
    return normalizeMemberIds(row.memberIds).includes(userId)
  }

  private matchesScope(
    row: JsonEnvironmentRow,
    filter: { tenantId?: string; ownerId?: string; accessibleBy?: string }
  ): boolean {
    if (filter.tenantId && row.tenantId !== filter.tenantId) return false
    if (filter.accessibleBy) {
      return this.matchesAccessibleBy(row, filter.accessibleBy)
    }
    if (filter.ownerId && row.ownerId !== filter.ownerId) return false
    return true
  }

  private filterRows(
    filter: EnvironmentListFilter,
    sortBy: 'id' | 'createdAt' | 'name' | 'shopId' = 'id',
    desc = false
  ): JsonEnvironmentRow[] {
    const q = filter.q != null ? String(filter.q).trim().toLowerCase() : ''
    const shopIdFilter = filter.shopId != null ? String(filter.shopId).trim() : ''
    const rows = this.store.readEnvironments().filter(row => {
      if (!this.matchesScope(row, filter)) return false
      if (filter.group && !matchesGroupFilter(row.group, filter.group)) return false
      const rowShopId = extractJddjShopId(row.payload || {})
      if (shopIdFilter && rowShopId !== shopIdFilter) return false
      if (filter.disabled === true && !(row.payload && row.payload.disabled === true)) return false
      if (filter.disabled === false && row.payload && row.payload.disabled === true) return false
      if (filter.beforeId != null && String(filter.beforeId).trim() !== '') {
        const before = Number(filter.beforeId)
        const idn = parseInt(String(row.envId), 10)
        if (!(Number.isFinite(before) && Number.isFinite(idn) && idn < before)) return false
      }
      if (q) {
        if (
          !matchesEnvironmentQuery({
            q,
            field: filter.qField,
            name: row.name,
            envId: row.envId,
            shopId: rowShopId,
            shopName: extractJddjShopName(row.payload || {}),
            phones: extractJddjPhones(row.payload || {}),
            subAccounts: extractJddjSubAccounts(row.payload || {})
          })
        ) {
          return false
        }
      }
      return true
    })
    const mul = desc ? -1 : 1
    rows.sort((a, b) => {
      if (sortBy === 'createdAt') {
        const ta = Date.parse(String(a.createdAt || '')) || 0
        const tb = Date.parse(String(b.createdAt || '')) || 0
        if (ta !== tb) return (ta - tb) * mul
      } else if (sortBy === 'name') {
        const byName = String(a.name || '').localeCompare(String(b.name || ''), 'zh')
        if (byName !== 0) return byName * mul
      } else if (sortBy === 'shopId') {
        const byShop = extractJddjShopId(a.payload).localeCompare(extractJddjShopId(b.payload), undefined, {
          numeric: true
        })
        if (byShop !== 0) return byShop * mul
      }
      return a.envId.localeCompare(b.envId, undefined, { numeric: true }) * mul
    })
    return rows
  }

  private mapRow(row: JsonEnvironmentRow): EnvironmentRecord {
    return {
      envId: row.envId,
      ownerId: row.ownerId,
      tenantId: row.tenantId,
      name: row.name,
      group: row.group,
      memberIds: normalizeMemberIds(row.memberIds),
      payload: row.payload || {},
      createdAt: row.createdAt,
      updatedAt: row.updatedAt
    }
  }

  private toRow(record: EnvironmentRecord): JsonEnvironmentRow {
    return {
      envId: record.envId,
      ownerId: record.ownerId,
      tenantId: record.tenantId,
      name: record.name,
      group: record.group,
      memberIds: normalizeMemberIds(record.memberIds),
      payload: record.payload || {},
      createdAt: record.createdAt,
      updatedAt: record.updatedAt
    }
  }
}
