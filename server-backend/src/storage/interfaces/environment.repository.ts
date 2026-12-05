import { EnvironmentRecord } from '../../environments/environment.types'

export type EnvironmentListFilter = {
  tenantId?: string
  ownerId?: string
  /** Match ownerId OR memberIds contains this user id */
  accessibleBy?: string
  /** Exact group name; empty/undefined = all.「默认分组」also matches empty group. */
  group?: string
  /** 按 qField 匹配环境 ID、门店或名称 */
  q?: string
  /** all | id | shop | name */
  qField?: string
  /** Exact match on payload.siteSnapshot.jddj.shopId */
  shopId?: string
  /** 仅返回数字 envId 小于该值的记录（配合 id 倒序，供自动刷新续刷） */
  beforeId?: string
  /** true 只看停用；false 排除停用。缺省不过滤。 */
  disabled?: boolean
}

export type EnvironmentPageOptions = {
  skip: number
  limit: number
  /** Default: id */
  sortBy?: 'id' | 'createdAt' | 'name' | 'shopId'
  /** Default: asc */
  sortOrder?: 'asc' | 'desc'
}

/** Lightweight group counts for /api/groups (no payload). */
export type EnvironmentGroupCountFilter = {
  tenantId?: string
  ownerId?: string
  accessibleBy?: string
}

export type EnvironmentGroupCount = {
  group: string
  count: number
}

/** Same scope as group counts: tenant-wide or owner-scoped. */
export type EnvironmentHomepageOptionsFilter = {
  tenantId?: string
  ownerId?: string
  accessibleBy?: string
}

export interface EnvironmentRepository {
  findByTenant(tenantId: string): Promise<EnvironmentRecord[]>
  findByOwner(ownerId: string): Promise<EnvironmentRecord[]>
  findByEnvId(envId: string): Promise<EnvironmentRecord | null>
  findByEnvIdAndTenant(envId: string, tenantId: string): Promise<EnvironmentRecord | null>
  findPage(
    filter: EnvironmentListFilter,
    options: EnvironmentPageOptions
  ): Promise<EnvironmentRecord[]>
  count(filter: EnvironmentListFilter): Promise<number>
  /** Aggregate counts by group field; empty group normalized by caller or as ''. */
  countByGroup(filter: EnvironmentGroupCountFilter): Promise<EnvironmentGroupCount[]>
  /** Distinct non-empty payload.homepage.value strings (no full payload). */
  listDistinctHomepages(filter: EnvironmentHomepageOptionsFilter): Promise<string[]>
  /** Max numeric envId for tenant; 0 if none */
  getMaxEnvId(tenantId: string): Promise<number>
  create(record: EnvironmentRecord): Promise<EnvironmentRecord>
  update(envId: string, record: Partial<EnvironmentRecord>): Promise<EnvironmentRecord | null>
  delete(envId: string): Promise<boolean>
}
