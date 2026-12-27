// This adapter is server-only and never bundled into the Cloudflare Worker.
// Node 22.13+ ships SQLite. Local tests exercise the same SQL as D1.
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Statement, WalletDatabase } from './store'

export function localDatabase(): WalletDatabase {
  const db = new DatabaseSync(':memory:')
  for (const name of ['0000_wallet', '0001_observations', '0002_agent_forecasts'])
    db.exec(readFileSync(join(process.cwd(), 'drizzle/' + name + '.sql'), 'utf8'))

  class LocalStatement implements Statement {
    constructor(
      private sql: string,
      private values: (string | number)[] = [],
    ) {}
    bind(...values: (string | number)[]) {
      return new LocalStatement(this.sql, values)
    }
    async first<T>() {
      return (db.prepare(this.sql).get(...this.values) as T | undefined) ?? null
    }
    async all<T>() {
      return { results: db.prepare(this.sql).all(...this.values) as T[] }
    }
    run() {
      db.prepare(this.sql).run(...this.values)
    }
  }

  return {
    prepare: (sql) => new LocalStatement(sql),
    async batch(statements) {
      db.exec('BEGIN')
      try {
        for (const statement of statements) (statement as LocalStatement).run()
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
  }
}
