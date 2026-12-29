# Magic Query (v5)

> **Status: specification. Implement exactly this.**
> Target: `@volcanicminds/backend` v5.
> This is also the **client migration guide**: section 9 maps every v4 form to its v5 form.
> The v4 behaviour is described in `docs/DATA_LAYER_MAGIC.md`, which v5 replaces.

The Magic Query turns an HTTP query string into a database query. It is public API: every
client, every admin UI, every integration depends on it. v5 breaks it **once**, on purpose, to
remove seven incoherences that could not be fixed compatibly. They are listed in section 8.

---

## 1. Shape of a request

```
GET /orders?status:eq=active&amount:gt=1000&_sort=-amount&_page=2&_pageSize=50
```

Two kinds of parameter, and nothing else:

| Kind | Form | Meaning |
|---|---|---|
| **Reserved** | starts with `_` | how to page, sort, project, count, combine |
| **Filter** | `field[:operator][alias]=value` | a condition on a column |

**Every reserved parameter starts with `_`.** In v4 some did (`_logic`) and some did not
(`page`, `sort`, `take`), so a column actually named `page` or `sort` was unreachable. In v5 the
prefix is the rule, with no exception: any parameter that does not start with `_` is a filter on
a column.

---

## 2. Reserved parameters

| Parameter | Default | Meaning |
|---|---|---|
| `_page` | `1` | page number, **1-based**. Anything but a whole number from 1 responds 400. A page past the offset ceiling responds 400 too, see section 2.1 |
| `_pageSize` | `25` | rows per page, a whole number from 1. Clamped to `maxPageSize` (default 100, configurable per app or via `VOLCANIC_MAX_PAGE_SIZE`). The applied value is reported in the `v-pageSize` response header |
| `_sort` | none | comma-separated fields; a leading `-` means descending: `_sort=-createdAt,name`. An unknown field responds **400**. The primary key always closes the order, see section 2.1 |
| `_after` | none | the primary key of the last row already read: the page starts after it, see section 2.1 |
| `_count` | `true` | `false` skips the exact total, see section 2.1. Any other value responds 400 |
| `_fields` | all but the sensitive | comma-separated projection, applied to the select: `_fields=id,name` returns those two. An unknown or sensitive field responds **400**. A sensitive field is never selected, with or without `_fields`, so no caller receives it. Which fields are sensitive is declared beside the table (SCHEMA_V5 §5); `sensitiveFields` of the route only adds to them |
| `_logic` | none | boolean expression over aliased conditions, see section 5 |
| `_withDeleted` | `false` | include soft-deleted rows. Allowed **only** if the route declares `allowWithDeleted: true`, otherwise 400 |

Removed from v4: `page`, `pageSize`, `sort`, `skip`, `take`. `skip`/`take` do not come back
under a new name: page and page size describe the same thing and having both invites two
answers to one question.

A reserved parameter written twice responds 400 (`QUERY_DUPLICATE_CONDITION`). On a route that
declares `getQueryParamsSchema` as its query string, the validation of the route refuses the
repetition first, with a 400 `FST_ERR_VALIDATION`.

### 2.1 Paging

**Every row is on exactly one page.** Rows that tie on the fields of `_sort` have no order between
them, and the database may return them differently for each page. The primary key therefore closes
every order, in the direction of the last field of `_sort`, ascending when there is no `_sort`. It
is read from the table: whatever its name, and every column of a composite one. A table without a
primary key has no such order, and its `_sort` must name fields that are unique together.

**The offset has a ceiling.** The database reads every row a page skips. A page that skips more
than `maxOffset` rows (the route's option, else `VOLCANIC_MAX_OFFSET`, default 100000) responds 400
`QUERY_OFFSET_TOO_LARGE`: narrow the filter, or walk the list with `_after`.

**`_after` walks a list of any length** at the same cost for every page:

```
?_count=false&_pageSize=100
?_count=false&_pageSize=100&_after=<primary key of the last row>
```

Repeat until `v-hasMore` is `false`. A row written or removed meanwhile moves no other row between
pages. `_after` needs an order by the primary key alone: no `_sort`, or `_sort=id` or `_sort=-id`
where `id` is the key. With any other `_sort`, with a `_page` past the first, or on a table whose key
has several columns, it responds 400 `QUERY_AFTER_NOT_ALLOWED`. With `_fields`, include the key.

**`_count=false` drops the total**, which on a large table can cost more than the page. The
response has no `v-total` and no `v-pageCount`; `v-hasMore` says whether another page follows, from
one more row read and not returned.

---

## 3. Filter grammar

```
field[:operator][alias]=value
```

- **field**: a column of the queried entity. The query layer joins nothing: `relation.column`
  responds **400** `QUERY_RELATION_NOT_ALLOWED`, and a route that needs a join writes that query.
- **operator**: one of section 4, **lowercase, exact match**. In v4 operator names matched
  case-insensitively (`:isEmpty`, `:ISEMPTY`); in v5 an unknown or wrongly-cased operator
  responds **400** instead of being treated as part of the column name.
- **alias**: `[alias]`, charset `[A-Za-z_][A-Za-z0-9_]{0,31}`, used only by `_logic`.
- **value**: always a string in the query string. Coercion rules in section 6.

Omitting the operator means `:eq`: `?status=active` is `?status:eq=active`.

**Repeating a field with the same operator and no alias** responds 400. It is ambiguous, and v4
silently kept the last one. **Giving one alias to two conditions** responds 400 too
(`QUERY_DUPLICATE_CONDITION`): `_logic` resolves an alias to one condition, and the other would
vanish from the query.

---

## 4. Operator catalogue

**Naming rule, uniform and without exceptions:**

- the **base** form is **case-sensitive**;
- the suffix **`i`** makes it case-insensitive: `:contains` / `:containsi`;
- the prefix **`n`** negates it: `:ncontains`, `:ncontainsi`.

In v4 the base form was case-**insensitive** or case-sensitive depending on the environment
variable `VOLCANIC_CASE_INSENSITIVE_DEFAULT`, so the same URL returned different results on two
servers of the same product. **That switch is removed.** Case sensitivity is a property of the
operator, visible in the URL.

**Each operator applies to some types of column.** On any other it responds 400
`QUERY_OPERATOR_NOT_APPLICABLE`, and the message lists the operators the column takes.

| Operators | Columns |
|---|---|
| `:null` | every type |
| `:eq` `:neq` `:in` `:nin` `:gt` `:ge` `:lt` `:le` `:between` `:nbetween` | text, whole and decimal numbers, boolean, date and timestamp, `uuid`, enum, `time` |
| `:eqi` `:neqi` `:empty` and the text matching of §4.3 | text (`text`, `varchar`, `char`, `citext`) |
| `:array*` | `text[]` |
| `:json*` | `jsonb` |

A column of a type not listed (`json`, `inet`, `interval`, an array of anything but text) takes
`:null` alone. The type is the one in the database: a custom type stored as `text` is a text column.

### 4.1 Null and empty

| Operator | Value | Meaning |
|---|---|---|
| `:null` | `true` / `false` | `IS NULL` / `IS NOT NULL` |
| `:empty` | `true` / `false` | `= ''` / `<> ''`, text columns only |

Any other value responds 400. Removed: `:notNull`, `:isEmpty`, `:isNotEmpty` (three operators
that duplicated two meanings, two of which ignored their value entirely).

### 4.2 Equality and set membership

| Operator | Example | Meaning |
|---|---|---|
| `:eq` / `:neq` | `status:eq=active` | exact, case-sensitive |
| `:eqi` / `:neqi` | `email:eqi=Foo@Bar.com` | exact, case-insensitive |
| `:in` / `:nin` | `id:in=a,b,c` | set membership, comma-separated, exact |

`:in` splits on `,` and does not support values containing a comma: that is a documented limit,
not a bug to work around with an escape character. An empty element (`a,,b`) responds 400.

### 4.3 Text matching

| Operator | Matches |
|---|---|
| `:contains` / `:containsi` / `:ncontains` / `:ncontainsi` | value anywhere |
| `:starts` / `:startsi` / `:nstarts` / `:nstartsi` | value at the beginning |
| `:ends` / `:endsi` / `:nends` / `:nendsi` | value at the end |
| `:like` / `:likei` / `:nlike` / `:nlikei` | raw pattern: `%` and `_` are wildcards |

**Escaping, and it is mandatory.** For `contains`, `starts` and `ends` the value is user data:
`%`, `_` and the escape character itself are escaped before building the pattern, and the query
is emitted with `ESCAPE '\'`. In v4 they were not, so `amount:contains=50%` searched for
anything starting with `50`. For `:like` the wildcards are the caller's intent and are **not**
escaped: that is the whole point of the operator. A `:like` pattern that ends with an escape
character escaping nothing responds 400.

### 4.4 Comparison

| Operator | Example | Meaning |
|---|---|---|
| `:gt` `:ge` `:lt` `:le` | `price:ge=100`, `createdAt:lt=2026-01-01` | numbers, dates, timestamps |
| `:between` / `:nbetween` | `createdAt:between=2026-01-01..2026-12-31` | inclusive range |

**The range separator is `..`, not `:`.** In v4 it was `:`, which collides with the operator
separator and with any ISO timestamp: `createdAt:between=2026-01-01T00:00:00Z:2026-12-31T23:59:59Z`
split into five parts and the condition was **silently dropped**. A malformed range now responds
400.

### 4.5 Arrays and JSON

| Operator | SQL |
|---|---|
| `:arrayContains` | `@>` |
| `:arrayContainedBy` | `<@` |
| `:arrayOverlaps` | `&&`, renamed from `:overlap` |
| `:jsonHasKey` | `?` |
| `:jsonHasAllKeys` | `?&` |
| `:jsonHasAnyKey` | `?\|` |

### 4.6 Removed

| Removed | Why | Use instead |
|---|---|---|
| `:raw` | interpolates a caller-supplied SQL fragment into the query. With a tenant container in reach it is a way across the boundary. The environment flag that gated it is removed too | write the query in your own service |
| `:eqs` `:neqs` `:containss` `:ncontainss` `:startss` `:nstartss` `:endss` `:nendss` `:likes` `:nlikes` | the `s` suffix meant "strict", which is now the meaning of the base form | drop the `s` |
| `:notNull` `:isEmpty` `:isNotEmpty` | see §4.1 | `:null=false`, `:empty=true|false` |

---

## 5. Boolean logic: `_logic`

Conditions are combined with `AND` by default. `_logic` expresses anything else.

```
?status:eq[s1]=pending&createdAt:ge[d1]=2026-01-01&status:eq[s2]=urgent&_logic=(s1 AND d1) OR s2
```

**Grammar**: aliases, the keywords `AND`, `OR`, `NOT` (case-insensitive), parentheses. Nothing
else. **Limits, all enforced, all responding 400 when exceeded:**

| Limit | Default | Configurable |
|---|---|---|
| expression length | 512 characters | yes |
| nesting depth | 8 | yes |
| number of aliases | 32 | yes |

**Errors that v4 hid and v5 reports:**

| Situation | v4 | v5 |
|---|---|---|
| unparseable expression | falls back to `AND` of everything, returning a different result set with no warning | **400** `QUERY_LOGIC_INVALID` |
| depth or length exceeded | recursion error caught, same silent fallback | **400** `QUERY_LOGIC_TOO_COMPLEX` |
| alias used in `_logic` but never defined | condition ignored | **400** `QUERY_LOGIC_UNKNOWN_ALIAS` |
| condition defined but never used in `_logic` | condition silently dropped | **400** `QUERY_LOGIC_UNUSED_ALIAS` |
| `_logic` present and some conditions have no alias | ambiguous | **400** `QUERY_LOGIC_MISSING_ALIAS` |

The silent fallback of v4 (`query.ts:199-202`) does not survive in any
form: an invalid expression is a caller error, and answering with a different query than the one
asked is worse than answering with an error.

---

## 6. Value coercion

| Column | Written | Read as |
|---|---|---|
| boolean | `true` / `false` (any case) | the boolean |
| `smallint`, `integer`, `bigint` | digits, with an optional sign | the number, inside the range of the column |
| `numeric`, `real`, `double precision` | a decimal number, exponent allowed | the number, inside the range of the column |
| date, timestamp | all digits | epoch **milliseconds**, never a bare year |
| date, timestamp | `YYYY-MM-DD` | that day at midnight UTC. The day must exist: `2026-02-31` is refused |
| date, timestamp | a full ISO instant with `Z` or an offset, `2026-03-04T10:00:00Z` or `2026-03-04T12:00:00+02:00` | that instant, to the millisecond |
| `uuid` | the hyphenated form | the uuid |
| enum | one of its values | the value |
| `time` | `HH:MM` or `HH:MM:SS` | the time of day |
| text | anything | the string as written |

Nothing else is read: any other value responds 400 `QUERY_INVALID_VALUE`, and so does a value that
contains a NUL character, on every column. An instant without its zone (`2026-03-04T10:00:00`) is
refused, because it would mean a different moment on each server. On a `date` column an epoch or an
instant stands for its day in UTC. Years go from 1 to 9999.

Coercion is driven by the **column type**, not by the shape of the string: `code:eq=0042` on a
text column stays the string `0042`. In v4 a numeric-looking string was coerced regardless, so
leading zeros were lost.

**Field names are the ones the response uses**, that is the camelCase form (`createdAt`), not
the column name in the database (`created_at`). A client filters on what it reads back.

The word `null` never means SQL NULL: on a text column it is that word, on any other it responds
400. `:null=true` is how one asks for NULL, and it works on every column type. In the same way
`true` and `false` are booleans only on a boolean column.

An empty value (`name:contains=`) responds **400**. In v4 it became the literal sentinel
`notFound` and searched for that string.

---

## 7. Response

Results are returned as the body; pagination travels in headers:

| Header | Meaning |
|---|---|
| `v-count` | rows in this response |
| `v-total` | rows matching the filter, ignoring pagination and `_after`. Absent with `_count=false` |
| `v-page` | page returned. Absent with `_after` |
| `v-pageSize` | page size **actually applied**, after clamping |
| `v-pageCount` | number of pages. Absent with `_count=false` |
| `v-hasMore` | `true` or `false`, whether another page follows. Only with `_count=false` or `_after` |

Errors use the framework's standard error body with a stable machine-readable `code`:

```
QUERY_UNKNOWN_FIELD · QUERY_UNKNOWN_OPERATOR · QUERY_OPERATOR_NOT_APPLICABLE
QUERY_INVALID_VALUE · QUERY_EMPTY_VALUE
QUERY_INVALID_PAGE · QUERY_OFFSET_TOO_LARGE · QUERY_AFTER_NOT_ALLOWED
QUERY_SENSITIVE_FIELD · QUERY_RELATION_NOT_ALLOWED · QUERY_INVALID_RANGE
QUERY_LOGIC_INVALID · QUERY_LOGIC_TOO_COMPLEX
QUERY_LOGIC_UNKNOWN_ALIAS · QUERY_LOGIC_UNUSED_ALIAS · QUERY_LOGIC_MISSING_ALIAS
QUERY_DUPLICATE_CONDITION · QUERY_WITH_DELETED_NOT_ALLOWED
```

The message names the offending parameter. It never echoes the value back verbatim into an
error string that could be reflected.

---

## 8. Engine

One engine, Postgres: on a server, or PGlite inside the process, which runs the same SQL. Every
operator of §4 exists on both, so none is refused for the engine. The `i` variants are `ILIKE`,
locale-aware.

---

## 9. v4 → v5 correspondence

| v4 | v5 | Note |
|---|---|---|
| `page=2` | `_page=2` | |
| `pageSize=50` | `_pageSize=50` | |
| `skip=100&take=50` | `_page=3&_pageSize=50` | removed |
| `sort=amount:desc` | `_sort=-amount` | the colon separator is gone |
| `sort=a:asc,b:desc` | `_sort=a,-b` | |
| `_logic=...` | `_logic=...` | unchanged, but errors are now 400 |
| `status:eq=active` | unchanged | **but** `:eq` is now case-sensitive by default |
| `name:eq=john` matching `John` | `name:eqi=john` | the old default depended on an env var |
| `:eqs` `:containss` `:startss` `:endss` `:likes` | `:eq` `:contains` `:starts` `:ends` `:like` | drop the `s` |
| `:notNull=true` | `:null=false` | |
| `:isEmpty` / `:isNotEmpty` | `:empty=true` / `:empty=false` | |
| `date:between=2026-01-01:2026-12-31` | `date:between=2026-01-01..2026-12-31` | |
| `:overlap` | `:arrayOverlaps` | |
| `:raw` | removed | no replacement by design |
| filter on `password` or another sensitive field | 400 | it was allowed and it was an oracle |
| invalid `_logic` returning results | 400 | |
| unknown sort field silently skipped | 400 | |
| `amount:contains=50%` treated `%` as a wildcard | `%` is escaped | use `:like` for patterns |

Every row of this table must appear in `docs/MIGRATION_V4_V5.md`.

---

## 10. `req.data()` and where parameters come from

`req.data()` returns the **merge of query string and body**, with the **body winning** on a
duplicate key. In v4 it returned one **or** the other (`lib/util/common.ts:9`): if the query
string had a single non-null value, the body was discarded entirely, so a v4 login posted to a URL
ending in `?x=1`, with the credentials in the body, failed with "Email not valid".

Two explicit accessors exist for code that must not guess: `req.queryData()` and
`req.bodyData()`. `req.data()` is for the handlers that search; one that writes takes
`req.bodyData()`, because a body schema closes the body alone: a key of the query string would reach the
row without anybody having checked it. The framework's own routes follow this
(`test/lib/writeSources.spec.ts`).

---

## 11. Implementation notes

1. One catalogue module declares, for each operator, its name, the kinds of column it accepts
   and its builder.
2. The parser rejects before it builds. Validation order: reserved parameters, then for each
   condition the operator name, the field, the operator on the type of the field and the value,
   then `_logic`. The first error wins and it is
   the one reported.
3. No condition is ever dropped silently. If the code has a branch that skips a condition, that
   branch is a bug: it must throw.
4. Views (`executeFindView` in v4) keep the same guard as entity queries: without an explicit
   handle in multi-tenant mode the call **throws**. There is no global fallback to
   fall back to any more.
5. The test suite runs the battery on PGlite: the rows a query returns, and the 400 with the
   right `code` when it is refused.
6. A list query keeps its statement per shape: the fields, operators, list lengths, `_logic`
   tree, `_withDeleted`, sort, whether there is an `_after`, and projection, never a value. Each operator validates and
   coerces in `bind`, so a kept shape still checks every request in full, and writes its SQL in
   `render` from the shape alone. A query with `extraWhere` is never kept: the shape cannot tell
   one caller's restriction from another's. Neither is a value its column encodes as SQL. At
   most 256 statements per table, least recently used out first (`docs/TUNING.md`).
   `test/db/queryCache.spec.ts` holds the data and security cases.
