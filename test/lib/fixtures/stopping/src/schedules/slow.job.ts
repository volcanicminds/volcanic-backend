import type { JobRun, JobSchedule } from '../../../../../../types/global.js'
import { say } from '../say.js'

export const schedule: JobSchedule = { active: true, type: 'interval', interval: { hours: 1, runImmediately: true } }

/** Works until it is told to stop, then takes a moment to put things in order. */
export async function job(_ctx: unknown, { signal }: JobRun) {
  say('job begins')
  await new Promise((resolve) => signal.addEventListener('abort', resolve))
  await new Promise((resolve) => setTimeout(resolve, 100))
  say('job ends')
}
