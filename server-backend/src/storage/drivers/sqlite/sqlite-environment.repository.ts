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
  DEFAULT_GROUP_NAME,
  isDefaultGroupFilter
} from '../../group-filter.util'
import { SqliteDatabaseService } from './sqlite-database.service'

interface EnvironmentRow {
  env_id: string
  owner_id: string
  tenant_id: string
  name: string
  group_name: string
  member_ids?: string | null
  payload: string
  created_at: string
  updated_at: string
}

@Injectable()
export class SqliteEnvironmentRepository implements EnvironmentRepository {
  constructor(private sqlite: SqliteDatabaseService) {}

  async findByTenant(tenantId: string): Promise<EnvironmentRecord[]> {
    const rows = this.sqlite
      .getDb()
      .prepare('SELECT * FROM environments WHERE tenant_id = ? ORDER BY env_id ASC')
      .all(tenantId) as EnvironmentRow[]
    return rows.map(row => this.mapRow(row))
  }

  async findByOwner(ownerId: string): Promise<EnvironmentRecord[]> {
    const rows = this.sqlite
      .getDb()
      .prepare('SELECT * FROM environments WHERE owner_id = ? ORDER BY env_id ASC')
      .all(ownerId) as EnvironmentRow[]
    return rows.map(row => this.mapRow(row))
  }

  async findByEnvId(envId: string): Promise<EnvironmentRecord | null> {
    const row = this.sqlite
      .getDb()
      .prepare('SELECT * FROM environments WHERE env_id = ? LIMIT 1')
      .get(envId) as EnvironmentRow | undefined
    return row ? this.mapRow(row) : null
  }

  async findByEnvIdAndTenant(envId: string, tenantId: string): Promise<EnvironmentRecord | null> {
    const row = this.sqlite
      .getDb()
      .prepare('SELECT * FROM environments WHERE env_id = ? AND tenant_id = ?')
      .get(envId, tenantId) as EnvironmentRow | undefined
    return row ? this.mapRow(row) : null
  }

  async findPage(
    filter: EnvironmentListFilter,
    options: EnvironmentPageOptions
  ): Promise<EnvironmentRecord[]> {
    const { sql, params } = this.buildWhere(filter)
    const skip = Math.max(0, options.skip || 0)
    const limit = Math.max(1, options.limit || 20)
    const desc = options.sortOrder === 'desc'
    const dir = desc ? 'DESC' : 'ASC'
    const orderSql = this.orderSql(options.sortBy, dir)
    const rows = this.sqlite
      .getDb()
      .prepare(`SELECT * FROM environments ${sql} ${orderSql} LIMIT ? OFFSET ?`)
      .all(...params, limit, skip) as EnvironmentRow[]
    return rows.map(row => this.mapRow(row))
  }

  async count(filter: EnvironmentListFilter): Promise<number> {
    const { sql, params } = this.buildWhere(filter)
    const row = this.sqlite
      .getDb()
      .prepare(`SELECT COUNT(*) AS c FROM environments ${sql}`)
      .get(...params) as { c: number }
    return Number(row?.c) || 0
  }

  async countByGroup(
    filter: EnvironmentGroupCountFilter
  ): Promise<EnvironmentGroupCount[]> {
    const { sql, params } = this.buildScopeWhere(filter)
    const rows = this.sqlite
      .getDb()
      .prepare(
        `SELECT IFNULL(group_name, '') AS g, COUNT(*) AS c
         FROM environments ${sql}
         GROUP BY IFNULL(group_name, '')`
      )
      .all(...params) as Array<{ g: string; c: number }>
    return rows.map(r => ({
      group: String(r.g || '').trim(),
      count: Number(r.c) || 0
    }))
  }

  async listDistinctHomepages(
    filter: EnvironmentHomepageOptionsFilter
  ): Promise<string[]> {
    const { sql, params } = this.buildScopeWhere(filter)
    const rows = this.sqlite
      .getDb()
      .prepare(
        `SELECT DISTINCT TRIM(json_extract(payload, '$.homepage.value')) AS homepage
         FROM environments
         ${sql}
         ${sql ? 'AND' : 'WHERE'}
           json_extract(payload, '$.homepage.value') IS NOT NULL
           AND TRIM(json_extract(payload, '$.homepage.value')) != ''`
      )
      .all(...params) as Array<{ homepage: string | null }>
    return rows
      .map(r => String(r.homepage || '').trim())
      .filter(Boolean)
  }

  async getMaxEnvId(tenantId: string): Promise<number> {
    const row = this.sqlite
      .getDb()
      .prepare(
        `SELECT MAX(CAST(env_id AS INTEGER)) AS maxId FROM environments WHERE tenant_id = ?`
      )
      .get(tenantId) as { maxId: number | null } | undefined
    const max = row?.maxId
    return Number.isFinite(max as number) ? Number(max) : 0
  }

  async create(record: EnvironmentRecord): Promise<EnvironmentRecord> {
    this.sqlite
      .getDb()
      .prepare(
        `INSERT INTO environments
         (env_id, owner_id, tenant_id, name, group_name, member_ids, payload, created_at, updated_at)
         VALUES (@envId, @ownerId, @tenantId, @name, @group, @memberIds, @payload, @createdAt, @updatedAt)`
      )
      .run({
        envId: record.envId,
        ownerId: record.ownerId,
        tenantId: record.tenantId,
        name: record.name,
        group: record.group,
        memberIds: JSON.stringify(normalizeMemberIds(record.memberIds)),
        payload: JSON.stringify(record.payload || {}),
        createdAt: record.createdAt,
        updatedAt: record.updatedAt
      })
    return (await this.findByEnvIdAndTenant(record.envId, record.tenantId))!
  }

  async update(envId: string, patch: Partial<EnvironmentRecord>): Promise<EnvironmentRecord | null> {
    const current = await this.findByEnvId(envId)
    if (!current) return null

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

    this.sqlite
      .getDb()
      .prepare(
        `UPDATE environments
         SET owner_id = @ownerId, name = @name, group_name = @group, member_ids = @memberIds,
             payload = @payload, updated_at = @updatedAt
         WHERE tenant_id = @tenantId AND env_id = @envId`
      )
      .run({
        envId: next.envId,
        tenantId: next.tenantId,
        ownerId: next.ownerId,
        name: next.name,
        group: next.group,
        memberIds: JSON.stringify(next.memberIds),
        payload: JSON.stringify(next.payload || {}),
        updatedAt: next.updatedAt
      })

    return this.findByEnvIdAndTenant(next.envId, next.tenantId)
  }

  async delete(envId: string): Promise<boolean> {
    const result = this.sqlite.getDb().prepare('DELETE FROM environments WHERE env_id = ?').run(envId)
    return result.changes > 0
  }

  private pushAccessibleBy(parts: string[], params: unknown[], userId: string) {
    // member_ids is a JSON array string, e.g. ["u1","u2"]
    parts.push(
      `(owner_id = ? OR EXISTS (
         SELECT 1 FROM json_each(IFNULL(NULLIF(member_ids, ''), '[]')) AS m WHERE m.value = ?
       ))`
    )
    params.push(userId, userId)
  }

  private buildScopeWhere(
    filter: EnvironmentGroupCountFilter | EnvironmentHomepageOptionsFilter
  ): { sql: string; params: unknown[] } {
    const parts: string[] = []
    const params: unknown[] = []
    if (filter.tenantId) {
      parts.push('tenant_id = ?')
      params.push(filter.tenantId)
    }
    if (filter.accessibleBy) {
      this.pushAccessibleBy(parts, params, filter.accessibleBy)
    } else if (filter.ownerId) {
      parts.push('owner_id = ?')
      params.push(filter.ownerId)
    }
    return {
      sql: parts.length ? `WHERE ${parts.join(' AND ')}` : '',
      params
    }
  }

  private buildWhere(filter: EnvironmentListFilter): { sql: string; params: unknown[] } {
    const parts: string[] = []
    const params: unknown[] = []
    if (filter.tenantId) {
      parts.push('tenant_id = ?')
      params.push(filter.tenantId)
    }
    if (filter.accessibleBy) {
      this.pushAccessibleBy(parts, params, filter.accessibleBy)
    } else if (filter.ownerId) {
      parts.push('owner_id = ?')
      params.push(filter.ownerId)
    }
    if (filter.group) {
      if (isDefaultGroupFilter(filter.group)) {
        parts.push("(group_name = ? OR group_name = '' OR group_name IS NULL)")
        params.push(DEFAULT_GROUP_NAME)
      } else {
        parts.push('group_name = ?')
        params.push(filter.group)
      }
    }
    const shopIdFilter = filter.shopId != null ? String(filter.shopId).trim() : ''
    if (shopIdFilter) {
      parts.push(`json_extract(payload, '$.siteSnapshot.jddj.shopId') = ?`)
      params.push(shopIdFilter)
    }
    if (filter.disabled === true) {
      parts.push(`json_extract(payload, '$.disabled') = 1`)
    } else if (filter.disabled === false) {
      parts.push(
        `(json_extract(payload, '$.disabled') IS NULL OR json_extract(payload, '$.disabled') = 0)`
      )
    }
    const beforeId = filter.beforeId != null ? String(filter.beforeId).trim() : ''
    if (beforeId) {
      const n = Number(beforeId)
      if (Number.isFinite(n)) {
        parts.push('CAST(env_id AS INTEGER) < ?')
        params.push(n)
      }
    }
    const q = filter.q != null ? String(filter.q).trim() : ''
    if (q) {
      const field = String(filter.qField || 'all').trim().toLowerCase()
      const like = `%${this.escapeLike(q)}%`
      const shopIdExpr = `CAST(IFNULL(json_extract(payload, '$.siteSnapshot.jddj.shopId'), '') AS TEXT)`
      const shopNameExpr = `IFNULL(json_extract(payload, '$.siteSnapshot.jddj.shopName'), '')`
      const clauses: string[] = []
      const want = (name: string) => field === 'all' || field === name
      if (want('name')) {
        clauses.push(`name LIKE ? ESCAPE '\\'`)
        params.push(like)
        clauses.push(`${shopNameExpr} LIKE ? ESCAPE '\\'`)
        params.push(like)
      }
      if (want('shop')) {
        clauses.push(`${shopIdExpr} LIKE ? ESCAPE '\\'`)
        params.push(like)
        if (field === 'shop') {
          clauses.push(`${shopNameExpr} LIKE ? ESCAPE '\\'`)
          params.push(like)
        }
      }
      if (want('id')) {
        if (/^\d+$/.test(q)) {
          clauses.push(`(env_id = ? OR env_id LIKE ? ESCAPE '\\')`)
          params.push(q, `${q}%`)
        } else {
          clauses.push(`env_id LIKE ? ESCAPE '\\'`)
          params.push(like)
        }
      }
      if (want('shopid')) {
        clauses.push(`${shopIdExpr} LIKE ? ESCAPE '\\'`)
        params.push(like)
      }
      const phoneLike = `%${this.escapeLike(q.replace(/[\s-]/g, ''))}%`
      const phoneExpr = (column: string) =>
        `REPLACE(REPLACE(IFNULL(${column}, ''), ' ', ''), '-', '') LIKE ? ESCAPE '\\'`
      if (want('phone')) {
        clauses.push(phoneExpr(`json_extract(payload, '$.siteSnapshot.jddj.phone')`))
        params.push(phoneLike)
        clauses.push(
          `EXISTS (SELECT 1 FROM json_each(json_extract(payload, '$.siteSnapshot.jddj.subAccounts')) sa WHERE ${phoneExpr(
            `json_extract(sa.value, '$.phone')`
          )})`
        )
        params.push(phoneLike)
      }
      if (want('sub')) {
        clauses.push(
          `EXISTS (SELECT 1 FROM json_each(json_extract(payload, '$.siteSnapshot.jddj.subAccounts')) sa WHERE IFNULL(json_extract(sa.value, '$.loginName'), '') LIKE ? ESCAPE '\\' OR IFNULL(json_extract(sa.value, '$.accountName'), '') LIKE ? ESCAPE '\\')`
        )
        params.push(like, like)
      }
      if (clauses.length) parts.push(`(${clauses.join(' OR ')})`)
    }
    return {
      sql: parts.length ? `WHERE ${parts.join(' AND ')}` : '',
      params
    }
  }

  private escapeLike(value: string): string {
    return String(value).replace(/[\\%_]/g, ch => `\\${ch}`)
  }

  private orderSql(sortBy: string | undefined, dir: string): string {
    const idOrder = `CAST(env_id AS INTEGER) ${dir}, env_id ${dir}`
    if (sortBy === 'createdAt') {
      return `ORDER BY datetime(created_at) ${dir}, ${idOrder}`
    }
    if (sortBy === 'name') {
      return `ORDER BY name COLLATE NOCASE ${dir}, ${idOrder}`
    }
    if (sortBy === 'shopId') {
      return `ORDER BY CAST(IFNULL(json_extract(payload, '$.siteSnapshot.jddj.shopId'), '') AS TEXT) ${dir}, ${idOrder}`
    }
    return `ORDER BY ${idOrder}`
  }

  private mapRow(row: EnvironmentRow): EnvironmentRecord {
    let payload: Record<string, unknown> = {}
    try {
      payload = JSON.parse(row.payload)
    } catch {
      payload = {}
    }
    let memberIds: string[] = []
    try {
      memberIds = normalizeMemberIds(JSON.parse(row.member_ids || '[]'))
    } catch {
      memberIds = []
    }
    return {
      envId: row.env_id,
      ownerId: row.owner_id,
      tenantId: row.tenant_id,
      name: row.name,
      group: row.group_name,
      memberIds,
      payload,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }
  }
}
