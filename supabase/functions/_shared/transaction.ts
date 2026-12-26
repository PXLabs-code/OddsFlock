import { register, apply, view } from './engine.ts'
import { seed } from './seed.ts'
import type { Actor, Command, State } from './model.ts'
export type Snapshot = State & { revision: number }
export interface Database {
  read(): Promise<Snapshot>
  commit(revision: number, patch: Partial<State>): Promise<boolean>
}
function changed<T extends { id: string }>(before: T[], after: T[]) {
  const original = new Map(before.map((x) => [x.id, JSON.stringify(x)]))
  return after.filter((x) => original.get(x.id) !== JSON.stringify(x))
}
export async function transact(database: Database, actor: Actor, cmd?: Command) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const before = await database.read()
    const now = Date.now(),
      state: State = before.revision ? structuredClone(before) : seed(now)
    const exists = before.users.some((u) => u.id === actor.id)
    register(state, actor, now)
    if (cmd) apply(state, actor, cmd, now)
    if (!exists || cmd) {
      const patch: Partial<State> = {
        markets: changed(before.markets, state.markets),
        users: changed(before.users, state.users),
        entries: state.entries.slice(before.entries.length),
        requests: state.requests.slice(before.requests.length),
        comments: state.comments.slice(0, state.comments.length - before.comments.length),
      }
      if (JSON.stringify(state.positions) !== JSON.stringify(before.positions))
        patch.positions = state.positions
      if (!(await database.commit(before.revision, patch))) continue
    }
    return view(state, actor, now)
  }
  throw new Error('conflict')
}
