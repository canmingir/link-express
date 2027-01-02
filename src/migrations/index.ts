import { randomUUID } from "crypto";
import type { QueryOptions, Transaction } from "sequelize";
import type { Sequelize } from "sequelize-typescript";
import { Umzug } from "umzug";
import type { Contribution } from "../kernel";
import { type Plan, statements, write } from "./generate";
import migrations from "./link";
import { compare, extensions, flatten, RECORDS, type Schema, snapshot, type Structure, structure, tables } from "./schema";
import type { Migration, MigrationContext } from "./types";

const BASELINE = "0001-baseline";
const LOCK = "hashtext('link-express.migrations')";
const LOCK_TIMEOUT = "5s";

const scratch = () => `link_scratch_${randomUUID().replace(/-/g, "")}`;
const enter = (schema: string) =>
  `SELECT set_config('search_path', '${schema}, ' || current_setting('search_path'), true)`;

const UNTRACKED =
  "Nothing was changed. If this database already has the current schema, mark it with the baseline command " +
  "(link-migrate baseline), then start the app again.";

interface Entry {
  id: string;
  layer: string;
  migration: Migration;
}

interface Connections {
  config: object;
  _connect(config: object): Promise<{ query(sql: string): Promise<{ rows: any[] }> }>;
  disconnect(connection: object): Promise<void>;
}

interface Expectation {
  created: Schema;
  extensions: string[];
  edits: { table: string; object: string; sql?: string }[];
}

interface Migrator {
  up(): Promise<string[]>;
  down(): Promise<string>;
  baseline(): Promise<string[]>;
  check(): Promise<string[]>;
  plan(layer: string, owners: Record<string, string>): Promise<Plan>;
  status(): Promise<{ id: string; applied: boolean }[]>;
  schema(): Promise<Schema>;
}

class MigrationFailure extends Error {
  constructor(
    message: string,
    readonly differences: string[] = [],
  ) {
    super([message, ...differences.map((line) => `  - ${line}`)].join("\n"));
    this.name = "MigrationFailure";
  }
}

const isBaseline = ({ migration }: Entry) => migration.name === BASELINE;

function validate(contributions: Contribution<Migration>[]): void {
  const last = new Map<string, string>();

  for (const { layer, item } of contributions) {
    const previous = last.get(layer);

    if (previous !== undefined && previous >= item.name) {
      throw new Error(`${layer}/${item.name} must have a unique name that sorts after ${layer}/${previous}`);
    }

    last.set(layer, item.name);
  }
}

function createMigrator(
  sequelize: Sequelize,
  contributions: Contribution<Migration>[],
  log: (message: string) => void = () => {},
): Migrator {
  if (sequelize.getDialect() !== "postgres") {
    throw new MigrationFailure(`migrations need Postgres, this database is ${sequelize.getDialect()}`);
  }

  const entries: Entry[] = contributions.map(({ layer, item }) => ({
    id: `${layer}/${item.name}`,
    layer,
    migration: item,
  }));

  const contextOf = (transaction?: Transaction): MigrationContext => ({
    query: async (sql, options: QueryOptions = {}) => {
      const [rows] = await sequelize.query(sql, { ...options, transaction });
      return rows as any[];
    },
  });

  const { query } = contextOf();

  const locked = async <T>(work: () => Promise<T>): Promise<T> => {
    const connections = sequelize.connectionManager as unknown as Connections;
    // Not connect(): only _connect() runs the beforeConnect hook that signs in with IAM.
    const holder = await connections._connect(connections.config);

    try {
      await holder.query(
        "BEGIN; SET LOCAL idle_in_transaction_session_timeout = 0; SET LOCAL statement_timeout = 0; SET LOCAL lock_timeout = 0",
      );

      const { rows } = await holder.query(`SELECT pg_try_advisory_xact_lock(${LOCK}) AS free`);

      if (!rows[0].free) {
        log("waiting for another instance to finish migrating");
        await holder.query(`SELECT pg_advisory_xact_lock(${LOCK})`);
      }

      return await work();
    } finally {
      await connections.disconnect(holder);
    }
  };

  const migrating = <T>(work: (context: MigrationContext) => Promise<T>): Promise<T> =>
    sequelize.transaction(async (transaction) => {
      const context = contextOf(transaction);
      await context.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
      return work(context);
    });

  const discarded = async <T>(work: (context: MigrationContext, transaction: Transaction) => Promise<T>): Promise<T> => {
    const transaction = await sequelize.transaction();

    try {
      return await work(contextOf(transaction), transaction);
    } finally {
      await transaction.rollback();
    }
  };

  const applied = async (run = query): Promise<string[]> => {
    const [{ exists }] = await run<{ exists: boolean }>(`SELECT to_regclass('"${RECORDS}"') IS NOT NULL AS exists`);
    if (!exists) return [];
    const rows = await run<{ name: string }>(`SELECT name FROM "${RECORDS}" ORDER BY applied_at, name`);
    return rows.map(({ name }) => name);
  };

  const prepare = (run = query) =>
    run(
      `CREATE TABLE IF NOT EXISTS "${RECORDS}" (name VARCHAR(255) PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp())`,
    );

  const record = (id: string, run: MigrationContext["query"]) =>
    run(`INSERT INTO "${RECORDS}" (name) VALUES ($1)`, { bind: [id] });

  const runner = (context: MigrationContext) =>
    new Umzug<MigrationContext>({
      context,
      migrations: entries.map(({ id, migration }) => ({
        name: id,
        up: () => migration.up(context),
        down: () => migration.down!(context),
      })),
      storage: {
        executed: () => applied(context.query),
        logMigration: async ({ name }) => {
          await record(name, context.query);
        },
        unlogMigration: async ({ name }) => {
          await context.query(`DELETE FROM "${RECORDS}" WHERE name = $1`, { bind: [name] });
        },
      },
      logger: undefined,
    });

  const apply = (id: string) =>
    migrating((context) => runner(context).up({ migrations: [id] })).catch((error) => {
      const entry = entries.find((candidate) => candidate.id === id)!;
      if (isBaseline(entry) && error?.cause?.original?.code === "42P07") {
        throw new MigrationFailure(`${error.cause.message} but ${id} is not recorded. ${UNTRACKED}`);
      }
      throw error;
    });

  const replayed = async <T>(work: (context: MigrationContext, owners: Record<string, string>) => Promise<T>): Promise<T> => {
    const owners: Record<string, string> = {};
    const schema = scratch();
    await query(`CREATE SCHEMA ${schema}`);

    try {
      for (const { layer, migration } of entries) {
        await sequelize.transaction(async (transaction) => {
          const context = contextOf(transaction);
          await context.query(enter(schema));
          await migration.up(context);
          for (const table of await tables(context.query)) owners[table] ??= layer;
        });
      }

      return await discarded(async (context) => {
        await context.query(enter(schema));
        return work(context, owners);
      });
    } finally {
      await query(`DROP SCHEMA ${schema} CASCADE`);
    }
  };

  const expectations = async (context: MigrationContext) => {
    const { query: run } = context;
    let installed = await extensions(run);
    const schema = scratch();
    const expected = new Map<string, Expectation>();
    let last: Schema = {};

    await run(`SAVEPOINT expected; CREATE SCHEMA ${schema}; ${enter(schema)}`);

    for (const entry of entries.filter(isBaseline)) {
      await entry.migration.up(context).catch((error) => {
        if (error?.original?.code !== "42710") throw error;
        throw new MigrationFailure(
          `${entry.id}: ${error.message}. A baseline has to use CREATE EXTENSION IF NOT EXISTS, the database may have it already`,
        );
      });
      const next = await snapshot(run);
      const previous = last;
      const present = await extensions(run);

      expected.set(entry.id, {
        extensions: present.filter((name) => !installed.includes(name)),
        created: Object.fromEntries(Object.entries(next).filter(([table]) => !previous[table])),
        edits: Object.keys(next)
          .filter((table) => previous[table])
          .flatMap((table) =>
            [...new Set([...Object.keys(previous[table]), ...Object.keys(next[table])])]
              .filter((object) => previous[table][object] !== next[table][object])
              .map((object) => ({ table, object, sql: next[table][object] })),
          ),
      });
      last = next;
      installed = present;
    }

    await run("ROLLBACK TO SAVEPOINT expected");

    return { expected, owned: Object.keys(last) };
  };

  const requireEmpty = async () => {
    if ((await tables(query)).length || (await applied()).length) {
      throw new MigrationFailure("this needs an empty database");
    }
  };

  const modelled = () =>
    discarded(async (context, transaction) => {
      await sequelize.sync({ transaction } as object);
      return structure(context.query);
    });

  return {
    up: () =>
      locked(async () => {
        const done = await applied();

        if (!done.length) {
          const existing = await tables(query);

          if (existing.length) {
            const { owned } = await discarded(expectations);
            const untracked = existing.filter((table) => owned.includes(table));

            if (untracked.length) {
              throw new MigrationFailure(
                `the database has ${untracked.length} of the app's tables (${untracked.slice(0, 5).join(", ")}${untracked.length > 5 ? ", …" : ""}) but no migration records. ${UNTRACKED}`,
              );
            }

            log(`tables no layer owns, left as they are: ${existing.join(", ")}`);
          }
        }

        const unknown = done.filter((id) => !entries.some((entry) => entry.id === id));
        if (unknown.length) log(`applied by another version of the app: ${unknown.join(", ")}`);

        await prepare();
        const pending = (await runner(contextOf()).pending()).map(({ name }) => name);
        for (const id of pending) await apply(id);
        return pending;
      }),

    down: () =>
      locked(async () => {
        const last = (await applied()).pop();
        if (!last) throw new MigrationFailure("no migration has been applied");

        const entry = entries.find(({ id }) => id === last);
        if (!entry) throw new MigrationFailure(`${last} is not part of this version of the app`);
        if (!entry.migration.down) throw new MigrationFailure(`${last} has no down and cannot be reverted`);

        await migrating((context) => runner(context).down({ migrations: [last] }));
        return last;
      }),

    baseline: () =>
      locked(() =>
        migrating(async (context) => {
          const { query: run } = context;
          const done = await applied(run);
          const pending = entries.filter((entry) => isBaseline(entry) && !done.includes(entry.id));
          if (!pending.length) return [];

          const { expected, owned } = await expectations(context);
          const current = await snapshot(run);
          const existing = Object.keys(current);

          const adopted = pending.filter(({ id }) => {
            const { created, edits } = expected.get(id)!;
            const names = Object.keys(created);
            return names.length
              ? names.some((table) => current[table])
              : edits.some(({ table, object, sql }) => sql !== undefined && current[table]?.[object] !== undefined);
          });

          if (!adopted.length) {
            throw new MigrationFailure("the database has none of the baseline's tables; start the app to create them");
          }

          for (const { migration } of adopted) await migration.adopt?.(context);

          const actual = await snapshot(run);
          const present = await extensions(run);
          const missing = adopted.flatMap(({ id }) => expected.get(id)!.extensions).filter((name) => !present.includes(name));
          const wanted: Schema = {};
          const found: Schema = {};
          const whole = new Set<string>();

          for (const { id } of adopted) {
            const { created, edits } = expected.get(id)!;

            for (const [table, objects] of Object.entries(created)) {
              whole.add(table);
              wanted[table] = { ...objects };
              if (actual[table]) found[table] = actual[table];
            }

            for (const { table, object, sql } of edits) {
              wanted[table] ??= {};
              if (sql === undefined) delete wanted[table][object];
              else wanted[table][object] = sql;

              if (whole.has(table)) continue;
              found[table] ??= {};
              if (actual[table]?.[object] !== undefined) found[table][object] = actual[table][object];
            }
          }

          const differences = [
            ...missing.map((name) => `extension ${name}: missing`),
            ...compare(wanted, found),
          ];

          if (differences.length) {
            throw new MigrationFailure(
              "the database does not match the baseline, nothing was marked:",
              differences,
            );
          }

          const others = existing.filter((table) => !owned.includes(table));
          if (others.length) log(`tables no layer owns, left as they are: ${others.join(", ")}`);

          await prepare(run);
          for (const { id } of adopted) await record(id, run);
          return adopted.map(({ id }) => id);
        }),
      ),

    check: () =>
      locked(async () => {
        await requireEmpty();

        const migrated = await replayed(({ query: run }) => snapshot(run));

        return compare(flatten(await modelled()), migrated);
      }),

    plan: (layer, owners) =>
      locked(async () => {
        await requireEmpty();

        const target = await modelled();

        return replayed(async (context, created) => {
          const owner = { ...created, ...owners };
          const current = await structure(context.query);
          const own = (found: Structure): Structure =>
            Object.fromEntries(Object.entries(found).filter(([table]) => owner[table] === layer));
          const others = (found: Structure): Structure =>
            Object.fromEntries(Object.entries(found).filter(([table]) => owner[table] !== layer));

          const foreign = compare(flatten(others(target)), flatten(others(current)));

          if (foreign.length) {
            throw new MigrationFailure(`these tables belong to a layer below ${layer}, change them there:`, foreign);
          }

          const forward = statements(own(current), own(target));

          if (forward.unsupported.length) {
            throw new MigrationFailure("these changes have to be written by hand:", forward.unsupported);
          }

          if (!forward.sql.length) return { up: [], warnings: [] };

          await context.query(forward.sql.join(";\n")).catch((error) => {
            throw new MigrationFailure(`Postgres refuses the generated SQL (${error.message}), write it by hand:`, forward.sql);
          });
          const remaining = compare(flatten(target), await snapshot(context.query));

          if (remaining.length) {
            throw new MigrationFailure("the generated SQL does not produce the schema of the models:", remaining);
          }

          const back = statements(own(target), own(current));
          let down: string[] | undefined;

          if (!back.unsupported.length) {
            const reverted = await context.query(back.sql.join(";\n")).then(
              () => true,
              () => false,
            );
            if (reverted && !compare(flatten(current), await snapshot(context.query)).length) down = back.sql;
          }

          return { up: forward.sql, down, warnings: forward.warnings };
        });
      }),

    status: async () => {
      const done = await applied();
      return entries.map(({ id }) => ({ id, applied: done.includes(id) }));
    },

    schema: () => snapshot(query),
  };
}

export { createMigrator, MigrationFailure, migrations, validate, write };
export type { Plan, Migration, MigrationContext, Migrator, Schema };
