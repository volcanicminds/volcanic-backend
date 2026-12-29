//
// Reading a text of SQL far enough to say what its statements are.
//
// For whoever refuses a statement by what it does: the guard on the session, and the migrations. It
// is not a parser. It knows what can hide a word or look like one: a comment, a string, a quoted
// name, a `$tag$`. One pass from left to right, so its time grows with the length of the text and
// with nothing else, whatever the text is: it runs on SQL nobody has checked yet.
//

/** One statement, without what only looks like SQL. */
export interface SqlStatement {
  /** A space for each comment, `''` for each string, ` $$ ` for each body, `"?"` for a name that is not one word. */
  readonly text: string
  /** What stands between two `$tag$`, as it is written: the code of a function or of a `do`, or a plain string. */
  readonly bodies: readonly string[]
}

/** What changes how the text after it is read. A word is taken whole: `a$b$` is a name, not the start of a body. */
const EDGE = /--|\/\*|[;'"]|\$(?:[a-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$|[a-z_\u0080-\uffff][\w$\u0080-\uffff]*/gi

const QUOTES = { "'": /'/g, '"': /"/g, escaped: /['\\]/g }

/** Past the sign that closes the quote opened before `from`, or the end of the text when none does. */
function endOfQuote(text: string, from: number, kind: keyof typeof QUOTES): number {
  const edge = new RegExp(QUOTES[kind])
  edge.lastIndex = from
  for (let found = edge.exec(text); found; found = edge.exec(text)) {
    // A sign written twice is a sign of the text, and so is the one after a backslash.
    if (found[0] !== '\\' && text[found.index + 1] !== found[0]) return edge.lastIndex
    edge.lastIndex = found.index + 2
  }
  return text.length
}

/** Past the end of the comment opened before `from`. Postgres nests them. */
function endOfComment(text: string, from: number): number {
  const edge = /\/\*|\*\//g
  edge.lastIndex = from
  for (let depth = 1; depth > 0; ) {
    const found = edge.exec(text)
    if (!found) return text.length
    depth += found[0] === '/*' ? 1 : -1
  }
  return edge.lastIndex
}

/** At the end of the line. For Postgres either sign ends one. */
function endOfLine(text: string, from: number): number {
  const edge = /[\n\r]/g
  edge.lastIndex = from
  return edge.exec(text)?.index ?? text.length
}

const GAP = /[ \t\n\r\f\v]+|--/y

/**
 * Past the quote that goes on with the string ended before `from`, or -1. A string goes on when
 * only spaces, line comments and at least one new line stand between it and the next quote.
 */
function reopened(text: string, from: number): number {
  const gap = new RegExp(GAP)
  gap.lastIndex = from
  let newLine = false
  for (let found = gap.exec(text); found; found = gap.exec(text)) {
    from = found[0] === '--' ? endOfLine(text, gap.lastIndex) : gap.lastIndex
    newLine ||= /[\n\r]/.test(found[0])
    gap.lastIndex = from
  }
  return newLine && text[from] === "'" ? from + 1 : -1
}

/**
 * The statements of `text`. `kept` is a string worth telling from the others: where it stands alone
 * between two quotes, in any case, it stays. A string with an escape in it, or written on more than
 * one line with `E''`, reads `'?'`: what it says is not known here.
 */
export function readSql(text: string, kept = ''): SqlStatement[] {
  const edge = new RegExp(EDGE)
  const statements: SqlStatement[] = []
  let out = ''
  let bodies: string[] = []
  let at = 0
  /** The first word of the statement, and the word before this one: '' at the start and after a `;`. */
  let first = ''
  let before = ''
  /** Inside `begin atomic ... end`, the body of a function written without quotes: its `;` end nothing. */
  let atomic = false

  const close = () => {
    if (out.trim()) statements.push({ text: out, bodies })
    out = first = before = ''
    bodies = []
    atomic = false
  }

  for (let found = edge.exec(text); found; found = edge.exec(text)) {
    const token = found[0]
    let end = edge.lastIndex
    out += text.slice(at, found.index)

    if (token === '--') {
      end = endOfLine(text, end)
      out += ' '
    } else if (token === '/*') {
      end = endOfComment(text, end)
      out += ' '
    } else if (token === ';') {
      before = ''
      if (atomic) out += ';'
      else close()
    } else if (token === "'") {
      end = endOfQuote(text, end, "'")
      out += stringOf(text.slice(found.index + 1, end - 1), kept)
    } else if (token === '"') {
      end = endOfQuote(text, end, '"')
      const name = text.slice(found.index + 1, end - 1)
      out += /^\w+$/.test(name) ? `"${name}"` : '"?"'
    } else if (token.startsWith('$')) {
      const stop = text.indexOf(token, end)
      bodies.push(text.slice(end, stop < 0 ? text.length : stop))
      end = stop < 0 ? text.length : stop + token.length
      out += ' $$ '
    } else {
      const word = token.length > 6 ? '' : token.toLowerCase()
      out += token
      if (word === 'e' && text[end] === "'") {
        const start = end + 1
        end = endOfQuote(text, start, 'escaped')
        const content = text.slice(start, end - 1)
        let known = !content.includes('\\')
        // What goes on with it is read with the same escapes, without an `E` of its own.
        for (let next = reopened(text, end); next >= 0; next = reopened(text, end)) {
          end = endOfQuote(text, next, 'escaped')
          known = false
        }
        out += known ? stringOf(content, kept) : "'?'"
      }
      if (word === 'atomic' && before === 'begin' && first === 'create') atomic = true
      else if (word === 'end' && (before === '' || before === 'atomic')) atomic = false
      first ||= word || token
      before = word || token
    }
    at = edge.lastIndex = end
  }
  out += text.slice(at)
  close()
  return statements
}

const stringOf = (content: string, kept: string): string =>
  kept && content.length === kept.length && content.toLowerCase() === kept ? `'${kept}'` : "''"

/** `commit prepared` and `rollback prepared` are not here: they end a transaction no connection is in. */
const CONTROLS = /^\s*(begin|start\s+transaction|commit(?!\s+prepared\b)|end|rollback(?!\s+prepared\b)|abort|prepare\s+transaction)\b/i
/** Undoes a part of the transaction and leaves it open. */
const TO_A_SAVEPOINT = /^\s*rollback\s+(?:work\s+|transaction\s+)?to\b/i

/** The words with which `statement` opens, ends or prepares a transaction, or null. A savepoint does none of them. */
export function transactionControl(statement: SqlStatement): string | null {
  const found = CONTROLS.exec(statement.text)
  if (!found || TO_A_SAVEPOINT.test(statement.text)) return null
  return found[1].toLowerCase().replace(/\s+/g, ' ')
}
