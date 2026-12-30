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

const UNTRACKED =
  "Nothing was changed. If this database already has the current schema, mark it with the baseline command " +
  "(link.migrate(app, \"baseline\")), then start the app again.";

interface Entry {
  id: string;
  layer: string;
  migration: Migration;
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

  const locked = <T>(work: () => Promise<T>): Promise<T> =>
    sequelize.transaction(async (transaction) => {
      const holder = contextOf(transaction);
      await holder.query(
        "SET LOCAL idle_in_transaction_session_timeout = 0; SET LOCAL statement_timeout = 0; SET LOCAL lock_timeout = 0",
      );

      const [{ free }] = await holder.query<{ free: boolean }>(`SELECT pg_try_advisory_xact_lock(${LOCK}) AS free`);

      if (!free) {
        log("waiting for another instance to finish migrating");
        await holder.query(`SELECT pg_advisory_xact_lock(${LOCK})`);
      }

      return work();
    });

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
            throw new MigrationFailure(
              `the database has ${existing.length} tables (${existing.slice(0, 5).join(", ")}${existing.length > 5 ? ", …" : ""}) but no migration records. ${UNTRACKED}`,
            );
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

          const before = await extensions(run);
          const expected = new Map<string, Schema>();

          await run(
            "SAVEPOINT expected; CREATE SCHEMA link_baseline; " +
              "SELECT set_config('search_path', 'link_baseline, ' || current_setting('search_path'), true)",
          );

          const seen = new Set<string>();

          for (const entry of entries.filter(isBaseline)) {
            await entry.migration.up(context);
            const own = Object.entries(await snapshot(run)).filter(([table]) => !seen.has(table));
            own.forEach(([table]) => seen.add(table));
            expected.set(entry.id, Object.fromEntries(own));
          }

          const missing = (await extensions(run)).filter((name) => !before.includes(name));
          await run("ROLLBACK TO SAVEPOINT expected");

          const existing = await tables(run);
          const adopted = pending.filter(({ id }) =>
            Object.keys(expected.get(id)!).some((table) => existing.includes(table)),
          );

          if (!adopted.length) {
            throw new MigrationFailure("the database has none of the baseline's tables; start the app to create them");
          }

          for (const { migration } of adopted) await migration.adopt?.(context);

          const actual = await snapshot(run);
          const wanted: Schema = Object.assign({}, ...adopted.map(({ id }) => expected.get(id)));
          const found = Object.fromEntries(Object.entries(actual).filter(([table]) => wanted[table]));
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

          const others = existing.filter((table) => !seen.has(table));
          if (others.length) log(`tables no layer owns, left as they are: ${others.join(", ")}`);

          await prepare(run);
          for (const { id } of adopted) await record(id, run);
          return adopted.map(({ id }) => id);
        }),
      ),

    check: () =>
      locked(async () => {
        await requireEmpty();

        const migrated = await discarded(async (context) => {
          for (const { migration } of entries) await migration.up(context);
          return snapshot(context.query);
        });

        return compare(flatten(await modelled()), migrated);
      }),

    plan: (layer, owners) =>
      locked(async () => {
        await requireEmpty();

        const target = await modelled();

        return discarded(async (context) => {
          const owner = { ...owners };

          for (const entry of entries) {
            await entry.migration.up(context);
            for (const table of await tables(context.query)) owner[table] ??= entry.layer;
          }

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

          await context.query(forward.sql.join(";\n"));
          const remaining = compare(flatten(target), await snapshot(context.query));

          if (remaining.length) {
            throw new MigrationFailure("the generated SQL does not produce the schema of the models:", remaining);
          }

          const back = statements(own(target), own(current));
          let down: string[] | undefined;

          if (!back.unsupported.length) {
            await context.query(back.sql.join(";\n"));
            if (!compare(flatten(current), await snapshot(context.query)).length) down = back.sql;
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
