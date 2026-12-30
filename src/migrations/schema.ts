import type { MigrationContext } from "./types";

export type Schema = Record<string, Record<string, string>>;

export interface Column {
  type: string;
  labels: string[] | null;
  notNull: boolean;
  identity: string;
  generated: string | null;
  fallback: string | null;
}

export type Structure = Record<
  string,
  { columns: Record<string, Column>; constraints: Record<string, string>; indexes: Record<string, string> }
>;

type Query = MigrationContext["query"];

const RECORDS = "LinkMigration";

const TABLES = `
  SELECT c.oid, c.relname
  FROM pg_class c
  WHERE c.relnamespace = current_schema()::regnamespace
    AND c.relkind IN ('r', 'p')
    AND c.relname <> '${RECORDS}'
    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')`;

async function tables(query: Query): Promise<string[]> {
  const rows = await query<{ relname: string }>(`${TABLES} ORDER BY c.relname`);
  return rows.map(({ relname }) => relname);
}

async function extensions(query: Query): Promise<string[]> {
  const rows = await query<{ extname: string }>("SELECT extname FROM pg_extension ORDER BY extname");
  return rows.map(({ extname }) => extname);
}

async function structure(query: Query): Promise<Structure> {
  const found: Structure = Object.fromEntries(
    (await tables(query)).map((table) => [table, { columns: {}, constraints: {}, indexes: {} }]),
  );

  const columns = await query<Column & { table: string; name: string }>(`
    WITH tables AS (${TABLES})
    SELECT t.relname AS table, a.attname AS name,
      format_type(a.atttypid, a.atttypmod) AS type,
      (SELECT json_agg(e.enumlabel ORDER BY e.enumsortorder)
        FROM pg_enum e JOIN pg_type y ON y.oid = a.atttypid
        WHERE e.enumtypid = CASE WHEN y.typelem <> 0 THEN y.typelem ELSE y.oid END) AS labels,
      a.attnotnull AS "notNull",
      a.attidentity::text AS identity,
      CASE WHEN a.attgenerated = '' THEN pg_get_expr(d.adbin, d.adrelid) END AS fallback,
      CASE WHEN a.attgenerated <> '' THEN pg_get_expr(d.adbin, d.adrelid) END AS generated
    FROM tables t
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum > 0 AND NOT a.attisdropped
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    ORDER BY t.relname, a.attnum`);

  for (const { table, name, ...column } of columns) found[table].columns[name] = column;

  const constraints = await query<{ table: string; name: string; sql: string }>(`
    WITH tables AS (${TABLES})
    SELECT t.relname AS table, c.conname AS name, pg_get_constraintdef(c.oid, true) AS sql
    FROM tables t JOIN pg_constraint c ON c.conrelid = t.oid AND c.contype <> 'n'
    ORDER BY 1, 2`);

  for (const { table, name, sql } of constraints) found[table].constraints[name] = sql;

  const indexes = await query<{ table: string; name: string; sql: string }>(`
    WITH tables AS (${TABLES})
    SELECT t.relname AS table, i.relname AS name, pg_get_indexdef(x.indexrelid, 0, true) AS sql
    FROM tables t
    JOIN pg_index x ON x.indrelid = t.oid
    JOIN pg_class i ON i.oid = x.indexrelid
    WHERE NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = x.indexrelid AND c.conrelid = t.oid)
    ORDER BY 1, 2`);

  for (const { table, name, sql } of indexes) found[table].indexes[name] = sql;

  return found;
}

const describe = ({ type, labels, notNull, identity, generated, fallback }: Column) =>
  [
    type,
    labels && `(${labels.map((label) => `'${label.replace(/'/g, "''")}'`).join(", ")})`,
    notNull && "NOT NULL",
    identity && `IDENTITY ${identity}`,
    generated && `GENERATED ${generated}`,
    fallback !== null && `DEFAULT ${fallback}`,
  ]
    .filter(Boolean)
    .join(" ");

const flatten = (found: Structure): Schema =>
  Object.fromEntries(
    Object.entries(found).map(([table, { columns, constraints, indexes }]) => [
      table,
      Object.fromEntries([
        ...Object.entries(columns).map(([name, column]) => [`column ${name}`, describe(column)]),
        ...Object.entries(constraints).map(([name, sql]) => [`constraint ${name}`, sql]),
        ...Object.entries(indexes).map(([name, sql]) => [`index ${name}`, sql]),
      ]),
    ]),
  );

const snapshot = async (query: Query): Promise<Schema> => flatten(await structure(query));

function compare(expected: Schema, actual: Schema): string[] {
  const names = (a: object, b: object) => [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();

  return names(expected, actual).flatMap((table) => {
    if (!actual[table]) return [`"${table}": missing`];
    if (!expected[table]) return [`"${table}": unexpected table`];

    return names(expected[table], actual[table]).flatMap((object) => {
      const wanted = expected[table][object];
      const found = actual[table][object];
      if (wanted === found) return [];
      if (found === undefined) return [`"${table}" ${object}: missing, expected ${wanted}`];
      if (wanted === undefined) return [`"${table}" ${object}: unexpected, found ${found}`];
      return [`"${table}" ${object}: expected ${wanted}, found ${found}`];
    });
  });
}

export { compare, extensions, flatten, RECORDS, snapshot, structure, tables };
