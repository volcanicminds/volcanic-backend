// Neither interval can be scheduled: one is under a second, the other is past what a timer holds.
const job = async () => {}
const every = (interval: object) => ({ schedule: { active: true, type: 'interval', interval }, job })

export const jobs = { short: every({ milliseconds: 999 }), long: every({ days: 25 }) }
