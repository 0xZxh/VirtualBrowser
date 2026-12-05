import { Injectable } from '@nestjs/common'
import { InjectModel } from '@nestjs/mongoose'
import { FilterQuery, Model } from 'mongoose'
import { Environment, EnvironmentDocument } from '../../../environments/environment.schema'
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
import { DEFAULT_GROUP_NAME, isDefaultGroupFilter } from '../../group-filter.util'

@Injectable()
export class MongoEnvironmentRepository implements EnvironmentRepository {
  constructor(@InjectModel(Environment.name) private envModel: Model<EnvironmentDocument>) {}

  async findByTenant(tenantId: string): Promise<EnvironmentRecord[]> {
    const docs = await this.envModel.find({ tenantId }).sort({ envId: 1 })
    return docs.map(doc => this.mapDoc(doc))
  }

  async findByOwner(ownerId: string): Promise<EnvironmentRecord[]> {
    const docs = await this.envModel.find({ ownerId }).sort({ envId: 1 })
    return docs.map(doc => this.mapDoc(doc))
  }

  async findByEnvId(envId: string): Promise<EnvironmentRecord | null> {
    const doc = await this.envModel.findOne({ envId })
    return doc ? this.mapDoc(doc) : null
  }

  async findByEnvIdAndTenant(envId: string, tenantId: string): Promise<EnvironmentRecord | null> {
    const doc = await this.envModel.findOne({ envId, tenantId })
    return doc ? this.mapDoc(doc) : null
  }

  async findPage(
    filter: EnvironmentListFilter,
    options: EnvironmentPageOptions
  ): Promise<EnvironmentRecord[]> {
    const skip = Math.max(0, options.skip || 0)
    const limit = Math.max(1, options.limit || 20)
    const desc: 1 | -1 = options.sortOrder === 'desc' ? -1 : 1
    const sortBy =
      options.sortBy === 'createdAt' || options.sortBy === 'name' || options.sortBy === 'shopId'
        ? options.sortBy
        : 'id'

    if (sortBy === 'createdAt') {
      const docs = await this.envModel
        .find(this.buildQuery(filter))
        .sort({ createdAt: desc, envId: desc })
        .skip(skip)
        .limit(limit)
      return docs.map(doc => this.mapDoc(doc))
    }

    const match = this.buildQuery(filter)
    const sort: Record<string, 1 | -1> =
      sortBy === 'name'
        ? { _name: desc, _envIdNum: desc }
        : sortBy === 'shopId'
          ? { _shopId: desc, _envIdNum: desc }
          : { _envIdNum: desc, envId: desc }
    const rows = await this.envModel.aggregate([
      { $match: match },
      {
        $addFields: {
          _envIdNum: {
            $convert: { input: '$envId', to: 'int', onError: 0, onNull: 0 }
          },
          _name: { $ifNull: ['$name', ''] },
          _shopId: {
            $toString: { $ifNull: ['$payload.siteSnapshot.jddj.shopId', ''] }
          }
        }
      },
      { $sort: sort },
      { $skip: skip },
      { $limit: limit }
    ])
    return rows.map(doc => this.mapDoc(doc as EnvironmentDocument))
  }

  async count(filter: EnvironmentListFilter): Promise<number> {
    return this.envModel.countDocuments(this.buildQuery(filter))
  }

  async countByGroup(
    filter: EnvironmentGroupCountFilter
  ): Promise<EnvironmentGroupCount[]> {
    const match = this.buildScopeMatch(filter)
    const rows = await this.envModel.aggregate<{ _id: string | null; count: number }>([
      { $match: match },
      {
        $group: {
          _id: { $ifNull: ['$group', ''] },
          count: { $sum: 1 }
        }
      }
    ])
    return rows.map(r => ({
      group: String(r._id || '').trim(),
      count: Number(r.count) || 0
    }))
  }

  async listDistinctHomepages(
    filter: EnvironmentHomepageOptionsFilter
  ): Promise<string[]> {
    const match = this.buildScopeMatch(filter)
    const rows = await this.envModel.aggregate<{ _id: string | null }>([
      { $match: match },
      {
        $project: {
          homepage: {
            $trim: {
              input: {
                $ifNull: ['$payload.homepage.value', '']
              }
            }
          }
        }
      },
      { $match: { homepage: { $ne: '' } } },
      { $group: { _id: '$homepage' } }
    ])
    return rows.map(r => String(r._id || '').trim()).filter(Boolean)
  }

  async getMaxEnvId(tenantId: string): Promise<number> {
    const result = await this.envModel.aggregate<{ max: number }>([
      { $match: { tenantId } },
      {
        $project: {
          n: {
            $convert: { input: '$envId', to: 'int', onError: 0, onNull: 0 }
          }
        }
      },
      { $group: { _id: null, max: { $max: '$n' } } }
    ])
    const max = result[0]?.max
    return Number.isFinite(max) ? max : 0
  }

  async create(record: EnvironmentRecord): Promise<EnvironmentRecord> {
    const doc = await this.envModel.create({
      envId: record.envId,
      ownerId: record.ownerId,
      tenantId: record.tenantId,
      name: record.name,
      group: record.group,
      memberIds: normalizeMemberIds(record.memberIds),
      payload: record.payload
    })
    return this.mapDoc(doc)
  }

  async update(envId: string, patch: Partial<EnvironmentRecord>): Promise<EnvironmentRecord | null> {
    const current = await this.findByEnvId(envId)
    if (!current) return null

    const doc = await this.envModel.findOneAndUpdate(
      { envId, tenantId: patch.tenantId ?? current.tenantId },
      {
        ...(patch.ownerId !== undefined ? { ownerId: patch.ownerId } : {}),
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.group !== undefined ? { group: patch.group } : {}),
        ...(patch.memberIds !== undefined
          ? { memberIds: normalizeMemberIds(patch.memberIds) }
          : {}),
        ...(patch.payload !== undefined ? { payload: patch.payload } : {})
      },
      { new: true }
    )
    return doc ? this.mapDoc(doc) : null
  }

  async delete(envId: string): Promise<boolean> {
    const result = await this.envModel.deleteOne({ envId })
    return result.deletedCount > 0
  }

  private buildScopeMatch(
    filter: EnvironmentGroupCountFilter | EnvironmentHomepageOptionsFilter
  ): FilterQuery<EnvironmentDocument> {
    const match: FilterQuery<EnvironmentDocument> = {}
    if (filter.tenantId) match.tenantId = filter.tenantId
    if (filter.accessibleBy) {
      match.$or = [{ ownerId: filter.accessibleBy }, { memberIds: filter.accessibleBy }]
    } else if (filter.ownerId) {
      match.ownerId = filter.ownerId
    }
    return match
  }

  private buildQuery(filter: EnvironmentListFilter): FilterQuery<EnvironmentDocument> {
    const query: FilterQuery<EnvironmentDocument> = {}
    if (filter.tenantId) query.tenantId = filter.tenantId
    const and: FilterQuery<EnvironmentDocument>[] = []
    if (filter.accessibleBy) {
      and.push({
        $or: [{ ownerId: filter.accessibleBy }, { memberIds: filter.accessibleBy }]
      })
    } else if (filter.ownerId) {
      query.ownerId = filter.ownerId
    }
    if (filter.group) {
      if (isDefaultGroupFilter(filter.group)) {
        and.push({
          $or: [
            { group: '' },
            { group: DEFAULT_GROUP_NAME },
            { group: { $exists: false } },
            { group: null as unknown as string }
          ]
        })
      } else {
        query.group = filter.group
      }
    }
    const shopIdFilter = filter.shopId != null ? String(filter.shopId).trim() : ''
    if (shopIdFilter) {
      query['payload.siteSnapshot.jddj.shopId'] = shopIdFilter
    }
    if (filter.disabled === true) {
      query['payload.disabled'] = true
    } else if (filter.disabled === false) {
      and.push({
        $or: [
          { 'payload.disabled': false },
          { 'payload.disabled': { $exists: false } },
          { 'payload.disabled': null as unknown as boolean }
        ]
      })
    }
    const beforeId = filter.beforeId != null ? String(filter.beforeId).trim() : ''
    if (beforeId && Number.isFinite(Number(beforeId))) {
      and.push({
        $expr: {
          $lt: [
            {
              $convert: { input: '$envId', to: 'int', onError: 0, onNull: 0 }
            },
            Number(beforeId)
          ]
        }
      })
    }
    const q = filter.q != null ? String(filter.q).trim() : ''
    if (q) {
      const field = String(filter.qField || 'all').trim().toLowerCase()
      const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const or: FilterQuery<EnvironmentDocument>[] = []
      const want = (name: string) => field === 'all' || field === name
      const shopIdAsText = {
        $toString: { $ifNull: ['$payload.siteSnapshot.jddj.shopId', ''] }
      }
      if (want('name')) {
        or.push({ name: { $regex: escaped, $options: 'i' } })
        or.push({ 'payload.siteSnapshot.jddj.shopName': { $regex: escaped, $options: 'i' } })
      }
      if (want('shop')) {
        or.push({
          $expr: {
            $regexMatch: { input: shopIdAsText, regex: escaped, options: 'i' }
          }
        })
        if (field === 'shop') {
          or.push({ 'payload.siteSnapshot.jddj.shopName': { $regex: escaped, $options: 'i' } })
        }
      }
      if (want('id')) {
        if (/^\d+$/.test(q)) {
          or.push({ envId: q })
          or.push({ envId: { $regex: `^${escaped}` } })
        } else {
          or.push({ envId: { $regex: escaped, $options: 'i' } })
        }
      }
      if (want('shopid')) {
        or.push({
          $expr: {
            $regexMatch: { input: shopIdAsText, regex: escaped, options: 'i' }
          }
        })
      }
      if (want('phone')) {
        const phoneRegex = q.replace(/[\s-]/g, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const compactPhone = (input: unknown) => ({
          $replaceAll: {
            input: {
              $replaceAll: {
                input: { $toString: { $ifNull: [input, ''] } },
                find: ' ',
                replacement: ''
              }
            },
            find: '-',
            replacement: ''
          }
        })
        or.push({
          $expr: {
            $regexMatch: {
              input: compactPhone('$payload.siteSnapshot.jddj.phone'),
              regex: phoneRegex,
              options: 'i'
            }
          }
        })
        or.push({
          $expr: {
            $anyElementTrue: {
              $map: {
                input: { $ifNull: ['$payload.siteSnapshot.jddj.subAccounts', []] },
                as: 'sa',
                in: {
                  $regexMatch: {
                    input: compactPhone('$$sa.phone'),
                    regex: phoneRegex,
                    options: 'i'
                  }
                }
              }
            }
          }
        })
      }
      if (want('sub')) {
        or.push({
          'payload.siteSnapshot.jddj.subAccounts.loginName': { $regex: escaped, $options: 'i' }
        })
        or.push({
          'payload.siteSnapshot.jddj.subAccounts.accountName': { $regex: escaped, $options: 'i' }
        })
      }
      if (or.length) and.push({ $or: or })
    }
    if (and.length === 1) {
      Object.assign(query, and[0])
    } else if (and.length > 1) {
      query.$and = and
    }
    return query
  }

  private mapDoc(doc: EnvironmentDocument): EnvironmentRecord {
    const createdAt = (doc as EnvironmentDocument & { createdAt?: Date }).createdAt
    const updatedAt = (doc as EnvironmentDocument & { updatedAt?: Date }).updatedAt
    return {
      envId: doc.envId,
      ownerId: doc.ownerId,
      tenantId: doc.tenantId,
      name: doc.name,
      group: doc.group,
      memberIds: normalizeMemberIds(doc.memberIds),
      payload: doc.payload || {},
      createdAt: createdAt?.toISOString() || new Date().toISOString(),
      updatedAt: updatedAt?.toISOString() || new Date().toISOString()
    }
  }
}
