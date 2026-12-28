//
// The query parameters a route declares are the ones the query layer reads. A client built from
// the description sends what it names, and a name nobody reads is refused as an unknown field.
//
import fastify from 'fastify'
import { expect } from 'expect'
import { getQueryParamsSchema } from '../../lib/schemas/common.js'
import { parseQuery, RESERVED } from '../../lib/database/query/index.js'
import { appTables } from '../../lib/database/schema/pg.js'

const { user } = appTables('public')

describe('schemas/common · the declared query parameters', () => {
  const properties = getQueryParamsSchema.properties as Record<string, { type: string; description: string }>

  it('are exactly the reserved ones', () => {
    expect(Object.keys(properties).sort()).toEqual([...RESERVED].sort())
    expect(Object.values(properties).every((p) => p.description.length > 0)).toBe(true)
  })

  it('reach the query layer through the validation of a route, so a wrong value has its own code', async () => {
    const app = fastify()
    app.addSchema(getQueryParamsSchema)
    app.get('/', { schema: { querystring: { $ref: 'getQueryParamsSchema' } } }, async (req) => {
      const { page, pageSize, withTotal, orderBy } = parseQuery(user, req.query as Record<string, unknown>)
      return { page, pageSize, withTotal, terms: orderBy.length }
    })

    const good = await app.inject('/?_page=2&_pageSize=10&_sort=-createdAt,email&_count=false&_fields=id,email&email:contains=a')
    expect([good.statusCode, good.json()]).toEqual([200, { page: 2, pageSize: 10, withTotal: false, terms: 3 }])
    for (const [query, code] of [
      ['_page=abc', 'QUERY_INVALID_PAGE'],
      ['_page=1.5', 'QUERY_INVALID_PAGE'],
      ['_count=maybe', 'QUERY_INVALID_VALUE'],
      ['page=2', 'QUERY_UNKNOWN_FIELD']
    ]) {
      const refused = await app.inject(`/?${query}`)
      expect([query, refused.statusCode, refused.json().code]).toEqual([query, 400, code])
    }
    await app.close()
  })
})
