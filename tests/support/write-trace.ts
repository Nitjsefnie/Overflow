import type { Sql } from "postgres";

/** A table's WAL block records (heap, indexes, TOAST) and the rows whose ctid, xmin or xmax moved. */
export type TableTrace = { wal: string[]; moved: Record<string, unknown>[] };

/** Snapshots `tables`; the reader returns each one's trace since. A row lock shows in both halves. Needs a superuser. */
export async function traceTableWrites(sql: Sql, tables: readonly string[]): Promise<() => Promise<Record<string, TableTrace>>> {
  await sql`create extension if not exists pg_walinspect`;
  const headers = async () => Promise.all(tables.map(async (table) => sql<{ header: string; row: Record<string, unknown> }[]>`
    select concat_ws(' ', t.ctid, t.xmin, t.xmax) as header, to_jsonb(t) as row from ${sql(table)} t`));
  const before = await headers();
  const [{ start }] = await sql<{ start: string }[]>`select pg_current_wal_insert_lsn()::text as start`;
  return async () => {
    const records = await sql<{ name: string; record: string }[]>`
      with relation as (
        select traced.name, pg_relation_filenode(r) as filenode
        from unnest(${tables}::text[]) traced(name) join pg_class t on t.oid = traced.name::regclass,
          unnest(array[t.oid, t.reltoastrelid] || array(select indexrelid from pg_index where indrelid in (t.oid, t.reltoastrelid))) r)
      select relation.name, w.resource_manager || '/' || w.record_type as record
      from pg_get_wal_block_info(${start}::pg_lsn, pg_current_wal_flush_lsn()) w
      join relation on relation.filenode = w.relfilenode
      where w.reldatabase = (select oid from pg_database where datname = current_database())
        -- Vacuum and on-access pruning tidy dead tuples on their own schedule; a write or lock is a Heap record.
        and w.resource_manager || '/' || w.record_type !~ '^(Heap2/(PRUNE|VISIBLE)|XLOG/FPI_FOR_HINT|Btree/(VACUUM|DELETE))'
      order by w.start_lsn, w.block_id`;
    const after = await headers();
    return Object.fromEntries(tables.map((table, index) => {
      const kept = new Set(before[index]!.map(({ header }) => header));
      const current = new Set(after[index]!.map(({ header }) => header));
      const moved = [...after[index]!.filter(({ header }) => !kept.has(header)),
        ...before[index]!.filter(({ header }) => !current.has(header))].map(({ row }) => row);
      return [table, { wal: records.filter(({ name }) => name === table).map(({ record }) => record), moved }];
    }));
  };
}
