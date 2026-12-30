import { eq, inArray } from 'drizzle-orm'
import type { ChangeRecord, DataHandle, NewChange, TrackingManagement, VQuery } from '../../../types/global.js'
import { executeCount, executeFind } from '../query/index.js'
import { sensitiveFieldsOf } from '../sensitive.js'
import { runtime, table, tableIfKnown, column, type RuntimeHandle } from './runtime.js'

//
// The audit trail.
//
// The context is a parameter, so a call without one cannot compile, and a failed write raises:
// an audit write that fails quietly leaves the trail empty and nobody told.
//
// `retrieveBy` returns the row as it stands BEFORE the request writes to it, not the audit
// history of the entity: its only caller is the tracker, and that row is what the tracker needs.
//
const NAME = 'trackingManager'

/** What each of `ids` is called in the table `name`, removed accounts included. */
async function labels(handle: RuntimeHandle, name: 'user' | 'token', label: string, ids: Array<string | null | undefined>) {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))]
  if (!wanted.length) return new Map<string, string>()
  const from = table(handle, name)
  const id = column(from, 'id')
  const rows: Array<{ id: string; label: string | null }> = await handle.db
    .select({ id, label: column(from, label) })
    .from(from)
    .where(inArray(id, wanted as never[]))
  return new Map(rows.map((row) => [row.id, row.label ?? row.id]))
}

export function createTrackingManager(): TrackingManagement {
  const changes = (ctx: unknown, what: string) => {
    const handle = runtime(ctx, `${NAME}.${what}`)
    return { handle, change: table(handle, 'changeLog') }
  }

  /**
   * The tracked row as it stands now, for the baseline of the diff.
   *
   * `null` means "no baseline", and it covers two situations the caller does not need to
   * tell apart: the row does not exist (a create), or the table is not one this handle
   * knows, i.e. it belongs to the consumer's own schema. In the second case the consumer
   * supplies the baseline itself by setting `req.trackingData`; the framework does not
   * guess, and it does not pretend the previous values were empty.
   */
  async function retrieveBy(ctx: DataHandle, entityName: string, entityId: string) {
    const handle = runtime(ctx, `${NAME}.retrieveBy`)
    const entity = tableIfKnown(handle, entityName)
    if (!entity) return null

    const id = column(entity, 'id')
    if (!id) return null

    const rows = await handle.db.select().from(entity).where(eq(id, entityId as never)).limit(1)
    return rows[0] ?? null
  }

  return {
    isImplemented: () => true,

    retrieveBy,

    async sensitiveFields(ctx: DataHandle, entityName?: string) {
      const handle = runtime(ctx, `${NAME}.sensitiveFields`)
      return [...sensitiveFieldsOf(entityName === undefined ? null : tableIfKnown(handle, entityName))]
    },

    async addChange(ctx: DataHandle, data: NewChange) {
      const { handle, change } = changes(ctx, 'addChange')
      const rows = await handle.db
        .insert(change)
        .values({
          userId: data.userId ?? null,
          tokenId: data.tokenId ?? null,
          impersonationId: data.impersonationId ?? null,
          status: String(data.status),
          entityName: String(data.entityName),
          entityId: String(data.entityId),
          contents: data.contents ?? {}
        })
        .returning()
      return rows[0]
    },

    async findQuery(ctx: DataHandle, query: VQuery) {
      const { handle, change } = changes(ctx, 'findQuery')
      const { headers, records } = await executeFind<ChangeRecord>(handle, change, query as never)
      const users = await labels(handle, 'user', 'email', records.map((row) => row.userId))
      const tokens = await labels(handle, 'token', 'name', records.map((row) => row.tokenId))
      const actorOf = (row: ChangeRecord) => users.get(row.userId ?? '') ?? tokens.get(row.tokenId ?? '') ?? null
      // `null` says that nobody is behind the change: a page asked without the two ids says nothing.
      const named = (row: ChangeRecord) => ('userId' in row && 'tokenId' in row ? { ...row, actor: actorOf(row) } : row)
      return { headers, records: records.map(named) } as never
    },

    async countQuery(ctx: DataHandle, query: VQuery) {
      const { handle, change } = changes(ctx, 'countQuery')
      return await executeCount(handle, change, query as never)
    }
  }
}
