// Bunker's own small database: settings and records that belong to Bunker rather than to a session.
// Sessions, messages and automations stay in the server's database.

import { Database } from "bun:sqlite"
import path from "node:path"

const migrations = [
  `create table settings (key text primary key, value text not null, updated integer not null)`,
  `create table records (
     kind text not null,
     id text not null,
     value text not null,
     created integer not null,
     updated integer not null,
     primary key (kind, id)
   )`,
  `create index records_kind_updated on records (kind, updated desc)`,
]

export type Db = ReturnType<typeof createDb>

export function createDb(folder: string) {
  const sqlite = new Database(path.join(folder, "bunker.db"), { create: true })
  sqlite.exec("pragma journal_mode = wal; pragma synchronous = normal;")
  const version = (sqlite.query("pragma user_version").get() as { user_version: number }).user_version
  migrations.slice(version).forEach((statement, index) => {
    sqlite.transaction(() => {
      sqlite.exec(statement)
      sqlite.exec(`pragma user_version = ${version + index + 1}`)
    })()
  })

  const getSetting = sqlite.query<{ value: string }, [string]>("select value from settings where key = ?")
  const dropSetting = sqlite.query("delete from settings where key = ?")
  const putSetting = sqlite.query(
    "insert into settings (key, value, updated) values (?, ?, ?) on conflict (key) do update set value = excluded.value, updated = excluded.updated",
  )
  const getRecord = sqlite.query<{ value: string }, [string, string]>(
    "select value from records where kind = ? and id = ?",
  )
  const listRecords = sqlite.query<{ value: string }, [string]>(
    "select value from records where kind = ? order by updated desc",
  )
  const putRecord = sqlite.query(
    "insert into records (kind, id, value, created, updated) values (?, ?, ?, ?, ?) on conflict (kind, id) do update set value = excluded.value, updated = excluded.updated",
  )
  const dropRecord = sqlite.query("delete from records where kind = ? and id = ?")

  return {
    /** One JSON value per key, with a default for keys never written. */
    setting<Value>(key: string, fallback: Value) {
      return {
        get(): Value {
          const row = getSetting.get(key)
          return row ? (JSON.parse(row.value) as Value) : fallback
        },
        /** Storing `undefined` forgets the key, so the next read gives the default again. */
        set(value: Value) {
          if (value === undefined) return void dropSetting.run(key)
          putSetting.run(key, JSON.stringify(value), Date.now())
        },
      }
    },
    /** A keyed collection of JSON documents of one kind. */
    records<Value>(kind: string) {
      return {
        get(id: string) {
          const row = getRecord.get(kind, id)
          return row ? (JSON.parse(row.value) as Value) : undefined
        },
        list() {
          return listRecords.all(kind).map((row) => JSON.parse(row.value) as Value)
        },
        put(id: string, value: Value) {
          const now = Date.now()
          putRecord.run(kind, id, JSON.stringify(value), now, now)
        },
        remove(id: string) {
          dropRecord.run(kind, id)
        },
      }
    },
    close: () => sqlite.close(),
  }
}
