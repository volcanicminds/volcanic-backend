/** A Magic Query: the reserved parameters, and one entry per condition (`'email:contains'`). */
export interface VQuery {
  _page?: number | string
  _pageSize?: number | string
  _after?: string
  _sort?: string
  _fields?: string
  _count?: boolean | string
  _logic?: string
  _withDeleted?: boolean | string
  [key: string]: unknown
}

export interface VHeaders {
  'v-count': number
  'v-pageSize': number
  /** Absent with `_after`. */
  'v-page'?: number
  /** Absent with `_count=false`, as is `v-pageCount`. */
  'v-total'?: number
  'v-pageCount'?: number
  /** `true` or `false`, present with `_count=false` or `_after`. */
  'v-hasMore'?: string
}

export interface VFindResult<T> {
  records: T[]
  headers: VHeaders
}
