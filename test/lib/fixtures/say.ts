/** One event of an application run by ./child.ts: its name, and what goes with it. */
export const say = (event: string) => process.stdout.write(`@${event}\n`)
