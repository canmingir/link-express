import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DataTypes, literal, type ModelAttributes, type ModelOptions } from "sequelize";
import { Column, Model, Sequelize, Table } from "sequelize-typescript";
import { createMigrator, type Migration, validate } from "../../dist/src/migrations";
import * as link from "../../dist/src/link";

const server = process.env.TEST_POSTGRES_URI;
if (!server) throw new Error("set TEST_POSTGRES_URI to a throwaway Postgres server");

delete process.env.PG;

const admin = new Sequelize(server, { logging: false });
const databases: string[] = [];
const connections: Sequelize[] = [];

async function createDatabase(): Promise<string> {
  const name = `link_test_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE DATABASE ${name}`);
  databases.push(name);
  const uri = new URL(server!);
  uri.pathname = `/${name}`;
  return uri.href;
}

function connect(uri: string): Sequelize {
  const sequelize = new Sequelize(uri, { logging: false });
  connections.push(sequelize);
  return sequelize;
}

const rows = async (db: Sequelize, sql: string) => (await db.query(sql))[0] as any[];
const tables = async (db: Sequelize) =>
  (await rows(db, "SELECT relname FROM pg_class WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace ORDER BY 1")).map(
    ({ relname }) => relname,
  );

const item = (name: string, up: string, rest: Partial<Migration> = {}): Migration => ({
  name,
  up: ({ query }) => query(up),
  ...rest,
});
const on = (layer: string, ...items: Migration[]) => items.map((migration) => ({ layer, item: migration }));
const message = (promise: Promise<unknown>) =>
  promise.then(
    () => "",
    (error) => String(error.message),
  );

const base = on("base", item("0001-baseline", `CREATE TABLE "A" (id INTEGER PRIMARY KEY, name TEXT)`));
const upper = on(
  "upper",
  item("0001-baseline", `CREATE TABLE "B" (id INTEGER PRIMARY KEY, a_id INTEGER REFERENCES "A" (id))`),
);

beforeAll(() => admin.authenticate());

afterEach(async () => {
  link.release();
  await Promise.all(connections.splice(0).map((connection) => connection.close()));
});

afterAll(async () => {
  for (const name of databases) await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
  await admin.close();
});

describe("up", () => {
  test("applies each layer in order and records it once", async () => {
    const db = connect(await createDatabase());
    const migrator = createMigrator(db, [...base, ...upper]);

    expect(await migrator.up()).toEqual(["base/0001-baseline", "upper/0001-baseline"]);
    expect(await migrator.up()).toEqual([]);
    expect(await tables(db)).toEqual(["A", "B", "LinkMigration"]);
  });

  test("a failing migration rolls back alone and is retried", async () => {
    const db = connect(await createDatabase());
    const broken = on("base", item("0002-half", `ALTER TABLE "A" ADD COLUMN x TEXT; SELECT 1 / 0`));
    const fixed = on("base", item("0002-half", `ALTER TABLE "A" ADD COLUMN x TEXT`));

    expect(await message(createMigrator(db, [...base, ...broken]).up())).toContain("division by zero");
    expect((await createMigrator(db, base).schema()).A["column x"]).toBeUndefined();
    expect(await createMigrator(db, [...base, ...fixed]).up()).toEqual(["base/0002-half"]);
  });

  test("instances starting together apply every migration once", async () => {
    const uri = await createDatabase();
    const slow = on("base", item("0001-baseline", `SELECT pg_sleep(0.3); CREATE TABLE "A" (id INTEGER PRIMARY KEY)`));
    const waits: string[] = [];

    const results = await Promise.all(
      [1, 2, 3].map(() => createMigrator(connect(uri), slow, (line) => waits.push(line)).up()),
    );

    expect(results.flat()).toEqual(["base/0001-baseline"]);
    expect(waits.length).toBe(2);
  });

  test("gives up on a locked table instead of blocking its readers", async () => {
    const uri = await createDatabase();
    const db = connect(uri);
    await createMigrator(db, base).up();
    const migrator = createMigrator(db, [...base, ...on("base", item("0002-x", `ALTER TABLE "A" ADD COLUMN x TEXT`))]);
    const holder = await connect(uri).transaction();

    try {
      await holder.sequelize.query(`SELECT * FROM "A"`, { transaction: holder });
      expect(await message(migrator.up())).toContain("lock timeout");
    } finally {
      await holder.rollback();
    }

    expect(await migrator.up()).toEqual(["base/0002-x"]);
  }, 15000);

  test("refuses a database that has tables but no records, and leaves it alone", async () => {
    const db = connect(await createDatabase());
    await db.query(`CREATE TABLE "A" (id INTEGER PRIMARY KEY, name TEXT)`);

    expect(await message(createMigrator(db, base).up())).toContain("no migration records");
    expect(await tables(db)).toEqual(["A"]);
  });

  test("refuses the untracked tables of a layer that joins later", async () => {
    const db = connect(await createDatabase());
    await createMigrator(db, base).up();
    await db.query(`CREATE TABLE "B" (id INTEGER PRIMARY KEY)`);

    expect(await message(createMigrator(db, [...base, ...upper]).up())).toContain("upper/0001-baseline is not recorded");
  });

  test("runs next to records of a newer version", async () => {
    const db = connect(await createDatabase());
    await createMigrator(db, [...base, ...upper]).up();
    const lines: string[] = [];

    expect(await createMigrator(db, base, (line) => lines.push(line)).up()).toEqual([]);
    expect(lines.join()).toContain("upper/0001-baseline");
  });
});

describe("down", () => {
  test("reverts the last migration, but never a baseline without a down", async () => {
    const db = connect(await createDatabase());
    const added = on(
      "base",
      item("0002-x", `ALTER TABLE "A" ADD COLUMN x TEXT`, { down: ({ query }) => query(`ALTER TABLE "A" DROP COLUMN x`) }),
    );
    const migrator = createMigrator(db, [...base, ...added]);
    await migrator.up();

    expect(await migrator.down()).toBe("base/0002-x");
    expect((await migrator.schema()).A["column x"]).toBeUndefined();
    expect(await message(migrator.down())).toContain("cannot be reverted");
    expect(await tables(db)).toEqual(["A", "LinkMigration"]);
  });
});

describe("baseline", () => {
  test("marks a matching database, keeps its rows and lets later migrations run", async () => {
    const db = connect(await createDatabase());
    await db.query(`CREATE TABLE "A" (name TEXT, id INTEGER PRIMARY KEY); INSERT INTO "A" VALUES ('kept', 1)`);
    const later = on("base", item("0002-x", `ALTER TABLE "A" ADD COLUMN x TEXT`));
    const migrator = createMigrator(db, [...base, ...later]);

    expect(await migrator.baseline()).toEqual(["base/0001-baseline"]);
    expect(await migrator.baseline()).toEqual([]);
    expect(await migrator.up()).toEqual(["base/0002-x"]);
    expect(await rows(db, `SELECT * FROM "A"`)).toEqual([{ id: 1, name: "kept", x: null }]);
    expect(await rows(db, "SELECT 1 FROM pg_namespace WHERE nspname = 'link_baseline'")).toEqual([]);
  });

  test("lists the differences and changes nothing", async () => {
    const db = connect(await createDatabase());
    await db.query(`CREATE TABLE "A" (id INTEGER PRIMARY KEY, name TEXT NOT NULL, extra TEXT)`);
    await db.query(`CREATE TABLE "B" (id INTEGER PRIMARY KEY, a_id INTEGER)`);
    const error = await message(createMigrator(db, [...base, ...upper]).baseline());

    expect(error).toContain('"A" column name: expected text, found text NOT NULL');
    expect(error).toContain('"A" column extra: unexpected');
    expect(error).toContain('"B" constraint B_a_id_fkey: missing');
    expect(await tables(db)).toEqual(["A", "B"]);
  });

  test("adopt fixes a known difference, and is undone when others remain", async () => {
    const uri = await createDatabase();
    const db = connect(uri);
    await db.query(`CREATE TABLE "A" (id INTEGER PRIMARY KEY, name TEXT DEFAULT '', extra TEXT)`);
    const adopting = on("base", {
      ...base[0].item,
      adopt: ({ query }) => query(`ALTER TABLE "A" ALTER COLUMN name DROP DEFAULT`),
    });
    const migrator = createMigrator(db, adopting);

    expect(await message(migrator.baseline())).toContain("extra");
    expect((await migrator.schema()).A["column name"]).toBe("text DEFAULT ''::text");
    await db.query(`ALTER TABLE "A" DROP COLUMN extra`);
    expect(await migrator.baseline()).toEqual(["base/0001-baseline"]);
  });

  test("leaves a layer that is new to the database pending", async () => {
    const db = connect(await createDatabase());
    await db.query(`CREATE TABLE "A" (id INTEGER PRIMARY KEY, name TEXT); CREATE TABLE "Old" (id INTEGER)`);
    const migrator = createMigrator(db, [...base, ...upper]);

    expect(await migrator.baseline()).toEqual(["base/0001-baseline"]);
    expect(await migrator.up()).toEqual(["upper/0001-baseline"]);
  });

  test("reports a missing extension", async () => {
    const db = connect(await createDatabase());
    await db.query(`CREATE TABLE "A" (id INTEGER PRIMARY KEY)`);
    const needs = on("base", item("0001-baseline", `CREATE EXTENSION unaccent; CREATE TABLE "A" (id INTEGER PRIMARY KEY)`));

    expect(await message(createMigrator(db, needs).baseline())).toContain("extension unaccent: missing");
  });
});

describe("plan", () => {
  const text = DataTypes.TEXT;
  const key = { type: DataTypes.INTEGER, primaryKey: true };
  type Models = Record<string, { attributes: ModelAttributes; options?: ModelOptions }>;

  async function plan(models: Models, contributions = base, layer = "base", owners: Record<string, string> = {}) {
    const db = connect(await createDatabase());
    for (const [name, { attributes, options }] of Object.entries(models)) {
      db.define(name, attributes, { freezeTableName: true, timestamps: false, ...options });
    }
    const all = { ...Object.fromEntries(Object.keys(models).map((name) => [name, "base"])), ...owners };
    const result = await createMigrator(db, contributions).plan(layer, all);
    expect(await tables(db)).toEqual([]);
    return result;
  }

  const A = { attributes: { id: key, name: text } };

  test("is empty when nothing changed", async () => {
    expect((await plan({ A })).up).toEqual([]);
  });

  test("adds a column with its default, and a down", async () => {
    const priority = { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 };
    const result = await plan({ A: { attributes: { ...A.attributes, priority } } });

    expect(result.up).toEqual([`ALTER TABLE "A" ADD COLUMN "priority" integer DEFAULT 0 NOT NULL`]);
    expect(result.down).toEqual([`ALTER TABLE "A" DROP COLUMN "priority"`]);
    expect(result.warnings).toEqual([]);
  });

  test("creates tables with enums, foreign keys and expression indexes", async () => {
    const result = await plan({
      A,
      Before: {
        attributes: {
          id: key,
          kind: { type: DataTypes.ENUM("it's", "b"), allowNull: false, defaultValue: "b" },
          tags: DataTypes.ARRAY(DataTypes.STRING),
          a_id: { type: DataTypes.INTEGER, references: { model: "A", key: "id" }, onDelete: "CASCADE" },
        },
        options: { indexes: [{ name: "before_x", unique: true, fields: [literal("COALESCE(a_id, -1)")] as never }] },
      },
    });

    expect(result.up.map((sql) => sql.split(" ").slice(0, 3).join(" "))).toEqual([
      'CREATE TYPE "enum_Before_kind"',
      'CREATE TABLE "Before"',
      'ALTER TABLE "Before"',
      "CREATE UNIQUE INDEX",
    ]);
    expect(result.down).toBeDefined();
  });

  test("warns before data is lost and points out a possible rename", async () => {
    const result = await plan({ A: { attributes: { id: key, title: text } } });

    expect(result.up).toContain(`ALTER TABLE "A" DROP COLUMN "name"`);
    expect(result.warnings.join()).toContain("its data are deleted; if it was renamed to title");
    expect((await plan({})).warnings.join()).toContain("A: the table and its rows are deleted");
  });

  test("warns about changes that fail on existing rows", async () => {
    const result = await plan({
      A: { attributes: { id: key, name: { type: DataTypes.STRING, allowNull: false }, x: { type: text, allowNull: false } } },
    });

    expect(result.warnings.length).toBe(3);
    expect(result.down).toBeDefined();
  });

  test("adds enum values in place, and refuses to remove them", async () => {
    const old = on(
      "base",
      item("0001-baseline", `CREATE TYPE "enum_E_k" AS ENUM ('a', 'c'); CREATE TABLE "E" (id INTEGER PRIMARY KEY, k "enum_E_k")`),
    );
    const E = (...values: string[]) => ({ E: { attributes: { id: key, k: DataTypes.ENUM(...values) } } });
    const result = await plan(E("a", "b", "c"), old);

    expect(result.up).toEqual([`ALTER TYPE "enum_E_k" ADD VALUE 'b' AFTER 'a'`]);
    expect(result.down).toBeUndefined();
    expect(await message(plan(E("a"), old))).toContain("written by hand");
  });

  test("refuses to add an enum value and use it in the same migration", async () => {
    const old = on(
      "base",
      item("0001-baseline", `CREATE TYPE "enum_E_k" AS ENUM ('a'); CREATE TABLE "E" (id INTEGER PRIMARY KEY, k "enum_E_k" DEFAULT 'a')`),
    );
    const E = (defaultValue: string) => ({ E: { attributes: { id: key, k: { type: DataTypes.ENUM("a", "b"), defaultValue } } } });

    expect(await message(plan(E("b"), old))).toContain("use it in the next");

    const first = await plan(E("a"), old);
    const added = [...old, ...on("base", item("0002-b", first.up.join(";\n")))];
    const second = await plan(E("b"), added);
    const all = [...added, ...on("base", item("0003-default", second.up.join(";\n")))];
    const db = connect(await createDatabase());

    expect(await createMigrator(db, all).up()).toEqual(["base/0001-baseline", "base/0002-b", "base/0003-default"]);
  });

  test("does not write changes to a lower layer's table", async () => {
    const changed = { A: { attributes: { ...A.attributes, x: text } } };
    expect(await message(plan(changed, base, "upper"))).toContain("belong to a layer below upper");
  });
});

describe("names", () => {
  test("must be unique and ascending within a layer only", () => {
    expect(() => validate([...base, ...upper])).not.toThrow();
    expect(() => validate([...base, ...base])).toThrow("base/0001-baseline");
    expect(() => validate(on("base", item("0002-b", ""), item("0001-a", "")))).toThrow("base/0001-a");
  });
});

describe("link", () => {
  const app = (postgres: object) =>
    link.init({ quiet: true, server: { listen: false }, project: { name: "test" }, postgres: { uri: "", ...postgres } } as link.LinkConfig);

  test("its models match its migrations and check leaves the database empty", async () => {
    const uri = await createDatabase();
    const { sequelize, migrator } = await link.database(await app({ uri }));
    connections.push(sequelize);

    expect(await migrator().check()).toEqual([]);
    expect(await tables(sequelize)).toEqual([]);
  });

  test("check reports a forgotten migration", async () => {
    const uri = await createDatabase();
    const { sequelize } = await link.database(await app({ uri }));
    connections.push(sequelize);
    const forgotten = createMigrator(sequelize, []);

    expect((await forgotten.check()).join()).toContain('"Notebook"');
    expect(await tables(sequelize)).toEqual([]);
  });

  test("generate writes a migration that works, and keeps the list in order", async () => {
    const directory = mkdtempSync(join(tmpdir(), "link-migrations-"));
    const uri = new URL(server!);
    uri.pathname = "/postgres";
    class Note extends Model {}
    const create = async (migrations: Migration[]) => {
      link.release();
      const created = await app({ uri: uri.href });
      return created.use({
        name: "host",
        setup(ctx) {
          Table({ tableName: "Note", timestamps: false })(Note);
          Column({ type: DataTypes.TEXT, defaultValue: "`${x}` \\\\ it's" })(Note.prototype, "text");
          ctx.contribute(link.points.models, Note as never);
          for (const migration of migrations) ctx.contribute(link.points.migrations, migration);
        },
      });
    };

    await link.migrate(await create([]), { directory }, ["generate", "baseline"]);
    const { default: migrations } = await import(join(directory, "index.ts"));

    expect(migrations.map(({ name }: Migration) => name)).toEqual(["0001-baseline"]);
    await link.migrate(await create(migrations), {}, ["check"]);
    await link.migrate(await create(migrations), { directory }, ["generate", "again"]);
    expect(readdirSync(directory).sort()).toEqual(["0001-baseline.ts", "index.ts"]);
    expect(await rows(admin, "SELECT 1 FROM pg_database WHERE datname LIKE 'link\\_%' AND datname NOT LIKE 'link\\_test\\_%'")).toEqual([]);
  });

  test("generate only runs on a local server", async () => {
    const remote = await app({ uri: "postgres://u:p@db.example.com:5432/live" });
    expect(await message(link.migrate(remote, { directory: "x" }, ["generate", "add-x"]))).toContain("only runs on a local Postgres");
  });

  test("migrates at startup when postgres.migrate is on, and only then", async () => {
    const uri = await createDatabase();
    const off = await app({ uri });
    await off.start();
    await off.stop();
    expect(await tables(connect(uri))).toEqual([]);

    const on = await app({ uri, migrate: true });
    await on.start();
    await on.stop();
    expect(await tables(connect(uri))).toContain("NotebookBlock");
  });

  test("does not start when the database is untracked", async () => {
    const uri = await createDatabase();
    await connect(uri).query(`CREATE TABLE "Organization" (id UUID PRIMARY KEY)`);
    const untracked = await app({ uri, migrate: true });

    expect(await message(untracked.start())).toContain("no migration records");
    expect(untracked.phase).toBe("failed");
  });

  test("rejects sync with migrate, and a database that is not Postgres", async () => {
    expect(await message(app({ migrate: true, sync: true }))).toContain("cannot be combined");
    link.release();
    const sqlite = await app({ uri: "sqlite::memory:", migrate: true });
    expect(await message(sqlite.start())).toContain("migrations need Postgres");
  });
});
