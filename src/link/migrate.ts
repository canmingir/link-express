import { randomUUID } from "crypto";
import type { Sequelize } from "sequelize-typescript";
import type { App } from "../kernel";
import { MigrationFailure, type Migrator, write } from "../migrations";

interface Database {
  sequelize: Sequelize;
  migrator(): Migrator;
  owners: Record<string, string>;
  names(layer: string): string[];
}

interface MigrateOptions {
  directory?: string;
  layer?: string;
  types?: string;
}

interface MigrateRequest {
  args: string[];
  options: MigrateOptions;
}

type Open = (name?: string) => Promise<Database>;

const databases = new WeakMap<App, Open>();

const REQUEST = Symbol.for("link-express.migrate");
const shared = globalThis as { [REQUEST]?: MigrateRequest };

function request(value: MigrateRequest): void {
  shared[REQUEST] = value;
}

const requested = (): MigrateRequest | undefined => shared[REQUEST];

function expose(app: App, open: Open): void {
  databases.set(app, open);
}

async function database(app: App, name?: string): Promise<Database> {
  const open = databases.get(app);
  if (!open) throw new Error("this app was not created with link.init");

  app.seal();
  return open(name);
}

const COMMANDS = ["status", "up", "down", "baseline", "check", "generate"];
const LOCAL = ["localhost", "127.0.0.1", "::1", "[::1]"];

async function temporary<T>(app: App, work: (database: Database) => Promise<T>): Promise<T> {
  const { sequelize } = await database(app);

  try {
    const { host, port } = sequelize.config;

    if (sequelize.getDialect() !== "postgres" || !LOCAL.includes(host ?? "")) {
      throw new MigrationFailure(`this creates a temporary database and only runs on a local Postgres, not on ${host}`);
    }

    const name = `link_${randomUUID().replace(/-/g, "")}`;
    await sequelize.query(`CREATE DATABASE ${name}`);
    console.log(`temporary database on ${host}:${port}`);

    try {
      const opened = await database(app, name);

      try {
        return await work(opened);
      } finally {
        await opened.sequelize.close();
      }
    } finally {
      await sequelize.query(`DROP DATABASE ${name} WITH (FORCE)`);
    }
  } finally {
    await sequelize.close();
  }
}

async function check(app: App): Promise<void> {
  const differences = await temporary(app, ({ migrator }) => migrator().check());

  if (differences.length) {
    throw new MigrationFailure("the migrations do not produce the schema of the models:", differences);
  }

  console.log("the migrations match the models");
}

async function generate(app: App, title: string | undefined, options: MigrateOptions): Promise<void> {
  if (!title || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(title)) {
    throw new Error("name the migration, for example: generate add-task-priority");
  }

  if (!options.directory) throw new Error("generate needs the directory of the migrations");

  const layer = options.layer ?? app.path[app.path.length - 1];
  if (!app.path.includes(layer)) throw new Error(`there is no layer ${layer} on the path ${app.path.join(" → ")}`);

  const { plan, names } = await temporary(app, async (opened) => ({
    plan: await opened.migrator().plan(layer, opened.owners),
    names: opened.names(layer),
  }));

  if (!plan.up.length) {
    console.log("nothing to generate, the migrations match the models");
    return;
  }

  const number = Number(names[names.length - 1]?.slice(0, 4) ?? 0) + 1;
  const name = `${String(number).padStart(4, "0")}-${title}`;
  if (number === 1) delete plan.down;
  const file = write(options.directory, options.types ?? "@canmingir/link-express/link", name, plan);

  console.log(`${plan.up.join(";\n")};\n\nwritten to ${file}`);
  if (!plan.down) console.log("it has no down, the change cannot be reverted automatically");
  for (const warning of plan.warnings) console.warn(`WARNING ${warning}`);
}

async function migrate(app: App, options: MigrateOptions = {}, args = process.argv.slice(2)): Promise<void> {
  const [command, title] = args;

  if (!COMMANDS.includes(command)) {
    throw new Error(`unknown migration command "${command ?? ""}", use one of: ${COMMANDS.join(", ")}`);
  }

  if (command === "check") return check(app);
  if (command === "generate") return generate(app, title, options);

  const { sequelize, migrator } = await database(app);

  try {
    const { host, port, database: name } = sequelize.config;
    console.log(`database ${name} on ${host}:${port}`);
    const migrations = migrator();

    if (command === "status") {
      for (const { id, applied } of await migrations.status()) console.log(`${applied ? "applied" : "pending"}  ${id}`);
    } else if (command === "up") {
      console.log(`applied: ${(await migrations.up()).join(", ") || "nothing pending"}`);
    } else if (command === "down") {
      console.log(`reverted: ${await migrations.down()}`);
    } else {
      console.log(`marked as applied: ${(await migrations.baseline()).join(", ") || "nothing left to mark"}`);
    }
  } finally {
    await sequelize.close();
  }
}

export { database, expose, migrate, request, requested };
export type { Database, MigrateOptions, Open };
