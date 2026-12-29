//
// An application that takes uploads, for test/lib/uploads.spec.ts. Its transfer manager reads the
// body to the end and answers on the raw response, as the tus server does.
//
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { FastifyInstance } from 'fastify'
import type { TransferManagement } from '../../../../types/global.js'
import { start } from '../../../../index.js'
import { say } from '../say.js'

const transferManager: TransferManagement = {
  isImplemented: () => true,
  getPath: () => '/files',
  getServer: () => null,
  onUploadCreate: () => {},
  onUploadFinish: () => {},
  onUploadTerminate: () => {},
  isValid: async () => true,
  removeOwned: async () => 0,
  async handle(req: IncomingMessage, res: ServerResponse, _owner?: string, options?: { cors?: 'host' }) {
    say(`cors ${options?.cors}`)
    let size = 0
    for await (const chunk of req) size += chunk.length
    res.writeHead(201, 'Created', ['Location', `/files/${size}`])
    res.end()
  }
}

const server: FastifyInstance = await start({ transferManager })
const address = server.server.address()
say(`port ${typeof address === 'object' ? address?.port : address}`)
