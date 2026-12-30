import fs from "fs";
import path from "path";
import type { Column, Structure } from "./schema";

interface Plan {
  up: string[];
  down?: string[];
  warnings: string[];
}

const id = (name: string) => `"${name.replace(/"/g, '""')}"`;
const literal = (value: string) => `'${value.replace(/'/g, "''")}'`;

const SERIAL: Record<string, string> = { smallint: "smallserial", integer: "serial", bigint: "bigserial" };

const serialOf = ({ type, fallback }: Column) => (fallback?.startsWith("nextval(") ? SERIAL[type] : undefined);

const definition = ({ type, notNull, fallback, identity, generated }: Column, serial?: string) =>
  [
    serial ?? type,
    generated ? `GENERATED ALWAYS AS (${generated}) STORED` : !serial && fallback !== null && `DEFAULT ${fallback}`,
    identity && `GENERATED ${identity === "a" ? "ALWAYS" : "BY DEFAULT"} AS IDENTITY`,
    notNull && "NOT NULL",
  ]
    .filter(Boolean)
    .join(" ");

const STRING = /^(?:text|character varying|character)(?:\((\d+)\))?(\[\])?$/;

function retype(column: string, from: string, to: string): { sql: string; warning: string } {
  const target = STRING.exec(to);
  const limit = target?.[1];
  const room = STRING.exec(from)?.[1];
  const direct = target && (!target[2] || from.endsWith("[]"));

  return {
    sql: `TYPE ${to}${direct ? "" : ` USING ${id(column)}::text::${to}`}`,
    warning:
      direct && limit && !(room && Number(room) <= Number(limit))
        ? `fails if a value is longer than ${limit} characters`
        : "check that every value converts",
  };
}

function enums(structure: Structure): Map<string, string[]> {
  const found = new Map<string, string[]>();

  for (const { columns } of Object.values(structure)) {
    for (const { type, labels } of Object.values(columns)) {
      if (labels) found.set(type.replace(/\[\]$/, ""), labels);
    }
  }

  return found;
}

function addedLabels(type: string, from: string[], to: string[]): string[] | null {
  if (from.join("\0") !== to.filter((label) => from.includes(label)).join("\0")) return null;

  return to.flatMap((label, index) => {
    if (from.includes(label)) return [];
    const place = index ? `AFTER ${literal(to[index - 1])}` : `BEFORE ${literal(from[0])}`;
    return [`ALTER TYPE ${type} ADD VALUE ${literal(label)} ${place}`];
  });
}

function statements(from: Structure, to: Structure): { sql: string[]; warnings: string[]; unsupported: string[] } {
  const dropped: string[] = [];
  const types: string[] = [];
  const created: string[] = [];
  const altered: string[] = [];
  const constraints: string[] = [];
  const indexes: string[] = [];
  const cleaned: string[] = [];
  const warnings: string[] = [];
  const unsupported: string[] = [];
  const fresh: { type: string; label: string }[] = [];

  const before = enums(from);
  const after = enums(to);

  for (const [type, labels] of after) {
    const old = before.get(type);

    if (!old) {
      types.push(`CREATE TYPE ${type} AS ENUM (${labels.map(literal).join(", ")})`);
    } else if (old.join("\0") !== labels.join("\0")) {
      const added = addedLabels(type, old, labels);
      if (added) {
        types.push(...added);
        fresh.push(...labels.filter((label) => !old.includes(label)).map((label) => ({ type, label })));
      } else unsupported.push(`${type}: enum values were removed or reordered`);
    }
  }

  for (const type of before.keys()) if (!after.has(type)) cleaned.push(`DROP TYPE ${type}`);

  for (const [table, target] of Object.entries(to)) {
    if (from[table]) continue;

    const inline = Object.entries(target.constraints).filter(([, sql]) => !sql.startsWith("FOREIGN KEY"));
    const lines = [
      ...Object.entries(target.columns).map(([name, column]) => `${id(name)} ${definition(column, serialOf(column))}`),
      ...inline.map(([name, sql]) => `CONSTRAINT ${id(name)} ${sql}`),
    ];
    created.push(`CREATE TABLE ${id(table)} (\n  ${lines.join(",\n  ")}\n)`);
  }

  for (const table of new Set([...Object.keys(from), ...Object.keys(to)])) {
    const source = from[table];
    const target = to[table];
    const name = id(table);

    for (const [constraint, sql] of Object.entries(source?.constraints ?? {})) {
      if (target ? target.constraints[constraint] !== sql : sql.startsWith("FOREIGN KEY")) {
        dropped.push(`ALTER TABLE ${name} DROP CONSTRAINT ${id(constraint)}`);
      }
    }

    if (!target) {
      cleaned.unshift(`DROP TABLE ${name}`);
      warnings.push(`${table}: the table and its rows are deleted`);
      continue;
    }

    for (const [index, sql] of Object.entries(source?.indexes ?? {})) {
      if (target.indexes[index] !== sql) dropped.push(`DROP INDEX ${id(index)}`);
    }

    for (const [constraint, sql] of Object.entries(target.constraints)) {
      const isNew = !source && !sql.startsWith("FOREIGN KEY");
      if (!isNew && source?.constraints[constraint] !== sql) {
        constraints.push(`ALTER TABLE ${name} ADD CONSTRAINT ${id(constraint)} ${sql}`);
      }
    }

    for (const [index, sql] of Object.entries(target.indexes)) {
      if (source?.indexes[index] !== sql) indexes.push(sql);
    }

    if (!source) continue;

    const removed = Object.keys(source.columns).filter((column) => !target.columns[column]);
    const added = Object.keys(target.columns).filter((column) => !source.columns[column]);

    for (const column of removed) {
      altered.push(`ALTER TABLE ${name} DROP COLUMN ${id(column)}`);
      const renamed = added.filter((other) => target.columns[other].type === source.columns[column].type);
      warnings.push(
        `${table}.${column}: the column and its data are deleted` +
          (renamed.length ? `; if it was renamed to ${renamed.join(" or ")}, use RENAME COLUMN instead` : ""),
      );
    }

    for (const column of added) {
      const wanted = target.columns[column];
      altered.push(`ALTER TABLE ${name} ADD COLUMN ${id(column)} ${definition(wanted, serialOf(wanted))}`);
      if (wanted.notNull && wanted.fallback === null && !wanted.identity && !wanted.generated) {
        warnings.push(`${table}.${column}: fails on a table with rows, it is required and has no default`);
      }
    }

    for (const [column, wanted] of Object.entries(target.columns)) {
      const old = source.columns[column];
      if (!old) continue;

      const alter = `ALTER TABLE ${name} ALTER COLUMN ${id(column)}`;

      if (old.identity !== wanted.identity || old.generated !== wanted.generated) {
        unsupported.push(`${table}.${column}: identity or generated expression changed`);
        continue;
      }

      const retyped = old.type !== wanted.type;

      if (retyped) {
        if (old.fallback !== null) altered.push(`${alter} DROP DEFAULT`);
        const { sql, warning } = retype(column, old.type, wanted.type);
        altered.push(`${alter} ${sql}`);
        warnings.push(`${table}.${column}: ${old.type} becomes ${wanted.type}, ${warning}`);
      }

      if (wanted.fallback !== null && (retyped || old.fallback !== wanted.fallback)) {
        altered.push(`${alter} SET DEFAULT ${wanted.fallback}`);
      } else if (wanted.fallback === null && old.fallback !== null && !retyped) {
        altered.push(`${alter} DROP DEFAULT`);
      }

      if (old.notNull !== wanted.notNull) {
        altered.push(`${alter} ${wanted.notNull ? "SET" : "DROP"} NOT NULL`);
        if (wanted.notNull) warnings.push(`${table}.${column}: fails if a row has no value, it becomes required`);
      }
    }
  }

  const users = [...created, ...altered, ...constraints, ...indexes];

  for (const { type, label } of fresh) {
    if (users.some((sql) => sql.includes(`${literal(label)}::${type}`))) {
      unsupported.push(
        `${type}: ${literal(label)} is added and used at once, which Postgres refuses in one transaction; add the value in one migration and use it in the next`,
      );
    }
  }

  return {
    sql: [...dropped, ...types, ...created, ...altered, ...constraints, ...indexes, ...cleaned],
    warnings,
    unsupported,
  };
}

const QUOTED_OR_BREAK = /'(?:[^']|'')*'|"(?:[^"]|"")*"|\n/g;

const block = (sql: string[]) =>
  sql
    .map((statement) => `      ${statement.replace(QUOTED_OR_BREAK, (part) => (part === "\n" ? "\n      " : part))};`)
    .join("\n")
    .replace(/[\\`]|\$\{/g, "\\$&")
    .replace(/\r/g, "\\r");

const variable = (name: string) => `m${name.replace(/-(.)/g, (_, letter: string) => letter.toUpperCase())}`;

function write(directory: string, types: string, name: string, { up, down }: Plan): string {
  const file = path.join(directory, `${name}.ts`);
  const steps = [["up", up] as const, ...(down ? [["down", down] as const] : [])].map(
    ([step, sql]) => `  ${step}: ({ query }) =>\n    query(\`\n${block(sql)}\n    \`),\n`,
  );

  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    file,
    `import type { Migration } from "${types}";\n\nconst migration: Migration = {\n  name: "${name}",\n${steps.join("")}};\n\nexport default migration;\n`,
    { flag: "wx" },
  );

  const names = fs
    .readdirSync(directory)
    .filter((entry) => /^\d{4}-[a-z0-9-]+\.ts$/.test(entry))
    .map((entry) => entry.slice(0, -3))
    .sort();

  fs.writeFileSync(
    path.join(directory, "index.ts"),
    [
      `import type { Migration } from "${types}";`,
      ...names.map((entry) => `import ${variable(entry)} from "./${entry}";`),
      "",
      "const migrations: Migration[] = [",
      ...names.map((entry) => `  ${variable(entry)},`),
      "];",
      "",
      "export default migrations;",
      "",
    ].join("\n"),
  );

  return file;
}

export { statements, write };
export type { Plan };
