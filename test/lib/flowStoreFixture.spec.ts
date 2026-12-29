//
// The flow store in memory that the engine's tests run on moves `version` where the real one does:
// a step that loses a race there is a step that loses it in the database.
//
import { expect } from 'expect'
import { fakeFlowStore } from './fixtures/flowStore.js'
import { VERSION_MOVES, versionMovesOf } from './fixtures/flowVersion.js'

describe('auth · the flow store of the tests', () => {
  it('moves the version of a flow at the writes that move it in the database', async () => {
    const { manager, rows } = fakeFlowStore()
    expect(await versionMovesOf(manager, {} as never, async (flowId) => rows.get(flowId)!.version)).toEqual(VERSION_MOVES)
  })
})
