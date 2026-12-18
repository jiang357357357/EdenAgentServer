import type { DatabaseSync } from "node:sqlite"
import { copyReferencedContent } from "./partition-content.ts"

interface Table {
  name: string
  columns: string[]
  foreign: { id: number; table: string; from: string; to: string }[]
}
const quote = (value: string) => '"' + value.replaceAll('"', '""') + '"'
function tables(db: DatabaseSync): Table[] {
  return db
    .prepare("SELECT name FROM legacy.sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((row) => {
      const name = String(row.name)
      return {
        name,
        columns: db
          .prepare(`PRAGMA legacy.table_info(${quote(name)})`)
          .all()
          .map((item) => String(item.name)),
        foreign: db
          .prepare(`PRAGMA legacy.foreign_key_list(${quote(name)})`)
          .all()
          .map((item) => ({
            id: Number(item.id),
            table: String(item.table),
            from: String(item.from),
            to: String(item.to),
          })),
      }
    })
}
function copy(db: DatabaseSync, table: Table, predicate: string): number {
  // The source may predate the in-place actor column migration. Keep its checkpoint keys intact.
  const actorTable = table.name === "actor_checkpoints" || table.name === "self_awake_diaries"
  const fields = table.columns.map(c => quote(actorTable && c === "assistant_id" ? "actor_id" : c)).join(",")
  return Number(
    db
      .prepare(
        `INSERT OR IGNORE INTO main.${quote(table.name)}(rowid,${fields}) SELECT x.rowid,${table.columns.map((c) => "x." + quote(c)).join(",")}
    FROM legacy.${quote(table.name)} x WHERE ${predicate}`,
      )
      .run().changes,
  )
}
function dependencies(table: Table): string[] {
  const groups = new Map<number, Table["foreign"]>()
  for (const key of table.foreign) groups.set(key.id, [...(groups.get(key.id) ?? []), key])
  return [...groups.values()].map(
    (keys) =>
      `(${keys.map((k) => `x.${quote(k.from)} IS NULL`).join(" OR ")} OR EXISTS(SELECT 1 FROM main.${quote(keys[0]!.table)} p WHERE ${keys.map((k) => `p.${quote(k.to)}=x.${quote(k.from)}`).join(" AND ")}))`,
  )
}
/** Import only rows reachable from verified account ownership; unowned global configuration stays quarantined. */
export function copyAccountRows(db: DatabaseSync, accountKey: string): void {
  const catalog = tables(db),
    byName = new Map(catalog.map((table) => [table.name, table]))
  db.prepare(
    "INSERT INTO sessions SELECT s.* FROM legacy.sessions s JOIN legacy.session_owners o ON o.session_id=s.id WHERE o.account_key=?",
  ).run(accountKey)
  db.prepare("INSERT INTO account_records SELECT * FROM legacy.account_records WHERE account_key=?").run(accountKey)
  db.prepare("INSERT INTO account_ui_preferences SELECT * FROM legacy.account_ui_preferences WHERE account_key=?").run(
    accountKey,
  )
  copy(db, byName.get("memories")!, "x.id IN (SELECT record_id FROM account_records WHERE kind='memory')")
  copy(db, byName.get("memos")!, "x.id IN (SELECT record_id FROM account_records WHERE kind='memo')")
  copy(db, byName.get("model_bindings")!, "x.session_key IN (SELECT id FROM sessions)")
  copy(
    db,
    byName.get("voice_audio_cache")!,
    "x.cache_key IN (SELECT cache_key FROM legacy.voice_speech_segments WHERE session_id IN (SELECT id FROM main.sessions))",
  )
  const included = new Set([
    "sessions",
    "memories",
    "memos",
    "model_bindings",
    "voice_audio_cache",
    "account_records",
    "account_ui_preferences",
  ])
  // Target event/run triggers rebuild these projections from the imported account's facts.
  // Copying source rowids can collide with generated rows or carry stale derived state.
  const excluded = new Set(["realm_meta", "schema_migrations", "blobs", "blob_owners", "request_contents",
    "self_awake_activations", "session_model_request_heads", "session_model_usage_heads", "self_awake_session_schedules"])
  let added = true
  while (added) {
    added = false
    for (const table of catalog) {
      if (included.has(table.name) || excluded.has(table.name)) continue
      const ownColumns = table.columns.filter((c) =>
        [
          "session_id",
          "source_session_id",
          "target_session_id",
          "root_session_id",
          "parent_session_id",
          "child_session_id",
          "sender_session_id",
        ].includes(c),
      )
      if (ownColumns.length || table.foreign.some((key) => included.has(key.table))) {
        included.add(table.name)
        added = true
      }
    }
  }
  let changed: number
  do {
    changed = 0
    for (const table of catalog) {
      if (
        !included.has(table.name) ||
        [
          "sessions",
          "account_records",
          "account_ui_preferences",
          "memories",
          "memos",
          "model_bindings",
          "voice_audio_cache",
        ].includes(table.name)
      )
        continue
      const scope = table.columns
        .filter((c) => c.endsWith("session_id"))
        .map((c) => `(x.${quote(c)} IS NULL OR x.${quote(c)}='' OR x.${quote(c)} IN (SELECT id FROM main.sessions))`)
      const roots = table.columns
        .filter((c) => c.endsWith("session_id"))
        .map((c) => `x.${quote(c)} IN (SELECT id FROM main.sessions)`)
      const parents = table.foreign
        .filter((key) => included.has(key.table))
        .map((key) => `EXISTS(SELECT 1 FROM main.${quote(key.table)} p WHERE p.${quote(key.to)}=x.${quote(key.from)})`)
      const predicates = [...scope, ...dependencies(table), `(${[...roots, ...parents].join(" OR ") || "0"})`]
      changed += copy(db, table, predicates.join(" AND "))
    }
  } while (changed)
  // Schedule delivery revisions include cancellation facts. Restore them after job triggers
  // and match by session identity; source rowids are unrelated to generated target rows.
  if (byName.has('self_awake_session_schedules')) {
    db.prepare(`INSERT INTO main.self_awake_session_schedules(session_id,job_id,revision,published_revision,initial_anchor,legacy_request_id)
      SELECT x.session_id,x.job_id,x.revision,0,x.initial_anchor,x.legacy_request_id FROM legacy.self_awake_session_schedules x
      WHERE x.session_id IN (SELECT id FROM main.sessions)
        AND (x.job_id IS NULL OR x.job_id IN (SELECT id FROM main.jobs))
      ON CONFLICT(session_id) DO UPDATE SET job_id=excluded.job_id,revision=excluded.revision,
        published_revision=0,initial_anchor=excluded.initial_anchor,legacy_request_id=excluded.legacy_request_id`).run()
  }
  // Inserting sessions fires the target database's default app classification trigger.
  // Copy the source classification explicitly because the generic INSERT OR IGNORE keeps that default row.
  if (byName.has("session_classification")) {
    db.prepare(`UPDATE main.session_classification SET
      purpose=(SELECT source.purpose FROM legacy.session_classification source WHERE source.session_id=session_classification.session_id),
      source_channel=(SELECT source.source_channel FROM legacy.session_classification source WHERE source.session_id=session_classification.session_id)
      WHERE EXISTS(SELECT 1 FROM legacy.session_classification source WHERE source.session_id=session_classification.session_id)`).run()
  }
  db.prepare(`UPDATE main.session_classification SET purpose='subagent',source_channel='internal'
    WHERE purpose='user_chat' AND (
      EXISTS(SELECT 1 FROM main.subagent_threads t WHERE t.child_session_id=session_classification.session_id)
      OR EXISTS(SELECT 1 FROM main.events e WHERE e.session_id=session_classification.session_id
        AND e.kind IN ('session.created','session.metadata.updated')
        AND json_extract(e.payload_json,'$.environment.sessionPurpose')='subagent'))`).run()
  db.prepare(`UPDATE main.session_classification SET purpose='self_awake',source_channel='internal'
    WHERE purpose='user_chat' AND (
      EXISTS(SELECT 1 FROM main.jobs j WHERE j.session_id=session_classification.session_id AND j.kind='self_awake')
      OR EXISTS(SELECT 1 FROM main.self_awake_runs r WHERE r.session_id=session_classification.session_id)
      OR EXISTS(SELECT 1 FROM main.events e WHERE e.session_id=session_classification.session_id
        AND e.kind IN ('session.created','session.metadata.updated')
        AND json_extract(e.payload_json,'$.environment.sessionPurpose')='self_awake'))`).run()
  copyReferencedContent(db, accountKey)
}
