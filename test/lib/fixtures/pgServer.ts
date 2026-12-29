//
// A server that speaks just enough of the Postgres protocol for the real `pg` to talk to it.
//
// It is not a database: it answers what the test tells it to, or cuts the line. What it is for is
// what neither a pool double nor PGlite can show, a connection that breaks under a statement.
//
import net from 'node:net'

export interface Answer {
  /** Nothing to return: `BEGIN`, `RESET`, an insert. */
  ok(tag?: string): void
  /** Rows of text columns. */
  rows(columns: string[], rows: (string | null)[][]): void
  error(code: string, message?: string, severity?: string): void
  /** Ends the line, as a server that stops does. */
  finish(): void
  /** Breaks the line, as a proxy or a crash does. */
  break(): void
}

export interface PgServer {
  readonly port: number
  readonly url: string
  /** Every statement that arrived, in order. */
  readonly statements: string[]
  /** How many connections are open now. */
  readonly open: number
  close(): Promise<void>
}

const message = (type: string, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts)
  const head = Buffer.alloc(5)
  head.write(type, 0)
  head.writeInt32BE(4 + body.length, 1)
  return Buffer.concat([head, body])
}
const text = (value: string): Buffer => Buffer.from(`${value}\0`)
const int16 = (value: number): Buffer => {
  const bytes = Buffer.alloc(2)
  bytes.writeInt16BE(value)
  return bytes
}
const READY = message('Z', Buffer.from('I'))
const TEXT_OID = 25

const column = (name: string): Buffer => {
  const about = Buffer.alloc(18)
  about.writeInt32BE(TEXT_OID, 6)
  about.writeInt16BE(-1, 10)
  return Buffer.concat([text(name), about])
}
const cell = (value: string | null): Buffer => {
  const length = Buffer.alloc(4)
  length.writeInt32BE(value === null ? -1 : Buffer.byteLength(value))
  return value === null ? length : Buffer.concat([length, Buffer.from(value)])
}

/** Listens on a free port of this machine. `onStatement` answers each statement, or leaves it waiting. */
export async function pgServer(onStatement: (statement: string, answer: Answer) => void): Promise<PgServer> {
  const statements: string[] = []
  const sockets = new Set<net.Socket>()

  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => undefined)
    let received = Buffer.alloc(0)
    let started = false
    let parsed = ''

    const answerTo = (statement: string, simple: boolean) => {
      // After a simple query the server says it is ready; after an extended one the client asks.
      const send = (...parts: Buffer[]) => socket.write(Buffer.concat(simple ? [...parts, READY] : parts))
      statements.push(statement)
      onStatement(statement, {
        ok: (tag = 'OK') => send(message('C', text(tag))),
        rows: (columns, rows) =>
          send(
            message('T', int16(columns.length), ...columns.map(column)),
            ...rows.map((row) => message('D', int16(row.length), ...row.map(cell))),
            message('C', text(`SELECT ${rows.length}`))
          ),
        error: (code, reason = 'refused by the test', severity = 'ERROR') =>
          send(message('E', text(`S${severity}`), text(`V${severity}`), text(`C${code}`), text(`M${reason}`), Buffer.from('\0'))),
        finish: () => socket.end(),
        break: () => socket.resetAndDestroy()
      })
    }

    const handle = (type: string, body: Buffer) => {
      if (type === 'Q') answerTo(body.toString('utf8', 0, body.length - 1), true)
      else if (type === 'P') {
        const from = body.indexOf(0) + 1
        parsed = body.toString('utf8', from, body.indexOf(0, from))
        socket.write(message('1'))
      } else if (type === 'B') socket.write(message('2'))
      else if (type === 'E') answerTo(parsed, false)
      else if (type === 'S') socket.write(READY)
      else if (type === 'X') socket.end()
    }

    socket.on('data', (chunk) => {
      received = Buffer.concat([received, chunk as Buffer])
      for (;;) {
        // The first message has no type: a length, a version, the parameters.
        const head = started ? 1 : 0
        if (received.length < head + 4) return
        const length = head + received.readInt32BE(head)
        if (received.length < length) return
        const [type, body] = [String.fromCharCode(received[0]), received.subarray(head + 4, length)]
        received = received.subarray(length)
        if (started) handle(type, body)
        else {
          started = true
          socket.write(Buffer.concat([message('R', Buffer.alloc(4)), READY]))
        }
      }
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as net.AddressInfo
  return {
    port,
    url: `postgres://u:p@127.0.0.1:${port}/d`,
    statements,
    get open() {
      return sockets.size
    },
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise((resolve) => server.close(resolve))
    }
  }
}
