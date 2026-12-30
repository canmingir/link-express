import "express-async-errors";
import { randomUUID } from "crypto";
import http from "http";
import Joi from "joi";
import type { Application, RequestHandler, Router } from "express";
import type { ModelCtor, Sequelize } from "sequelize-typescript";
import { type App, createApp, KernelError, type LayerContext, type LayerDefinition, point } from "../kernel";
import * as configModule from "../config";
import type { Config } from "../config";
import { createSequelize, internalModels, seed, seeding, type Seed } from "../database";
import * as error from "../error";
import { event as client } from "../event/client";
import type { EventPayload, InitOptions } from "../event/client";
import * as platform from "../platform";
import { google } from "../lib/google";
import {
  createMigrator,
  type Migration,
  MigrationFailure,
  migrations as linkMigrations,
  type Migrator,
  validate as validateMigrations,
  write,
} from "../migrations";

interface Route {
  path: string;
  router: Router;
  public?: boolean;
}

interface Middleware {
  name: string;
  handler: RequestHandler;
}

interface Subscription {
  type: string;
  handler: (payload: any) => unknown;
}

interface EventBus {
  name: string;
  init(options: InitOptions): Promise<void>;
  publish(type: string, payload: EventPayload): Promise<void>;
  subscribe(type: string, handler: (payload: any) => unknown): Promise<unknown>;
  disconnect(): Promise<void>;
}

interface NavItem {
  id: string;
  title: string;
  path: string;
  icon?: string;
  order?: number;
}

interface LinkConfig extends Partial<Config> {
  event?: InitOptions;
  server?: { port?: number; listen?: boolean };
  quiet?: boolean;
}

const points = {
  routes: point<Route>("link.routes"),
  middleware: point<Middleware>("link.middleware"),
  models: point<ModelCtor>("link.models"),
  seeds: point<Seed>("link.seeds"),
  migrations: point<Migration>("link.migrations"),
  events: point<Subscription>("link.events"),
  eventBus: point<EventBus>("link.eventBus"),
  navigation: point<NavItem>("link.navigation"),
};

const socketBus: EventBus = {
  name: "link-express",
  init: (options) => client.init(options),
  publish: (type, payload) => client.publish(type, payload),
  subscribe: (type, handler) =>
    client.subscribe(type, async (payload) => {
      await handler(payload);
    }),
  disconnect: () => client.disconnect(),
};

interface Database {
  sequelize: Sequelize;
  migrator(): Migrator;
  owners: Record<string, string>;
  names(layer: string): string[];
}

interface MigrateOptions {
  directory?: string;
  types?: string;
}

const databases = new WeakMap<App, (name?: string) => Promise<Database>>();

let instance: App | null = null;

function claim(create: () => App): App {
  if (instance && !["stopped", "failed"].includes(instance.phase)) {
    throw new KernelError(
      "INSTANCE_EXISTS",
      `an app is already ${instance.phase} on the path ${instance.path.join(" → ")}`,
    );
  }

  instance = create();
  return instance;
}

function release(): void {
  instance = null;
}

async function init(config: LinkConfig = {}): Promise<App> {
  const app = claim(() => createApp({ log: config.quiet ? () => {} : undefined }));
  return app.use(layer(config, (open) => databases.set(app, open)));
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

  const layer = app.path[app.path.length - 1];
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

async function run(app: App): Promise<App> {
  await app.start();

  const shutdown = () =>
    app.stop().then(
      () => process.exit(0),
      (reason) => {
        console.error(reason);
        process.exit(1);
      },
    );

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  return app;
}

function migrations(ctx: LayerContext, items: readonly Migration[]): void {
  for (const item of items) ctx.contribute(points.migrations, item);
}

function signatures(route: Route): string[] {
  const stack = (route.router as unknown as {
    stack?: { route?: { path: string; methods: Record<string, boolean> } }[];
  }).stack ?? [];

  return stack.flatMap((entry) =>
    entry.route
      ? Object.keys(entry.route.methods).map(
          (method) =>
            `${method.toUpperCase()} ${`${route.path}${entry.route!.path}`.replace(/\/$/, "") || "/"}`,
        )
      : [],
  );
}

function layer(config: LinkConfig, expose: (open: (name?: string) => Promise<Database>) => void): LayerDefinition {
  if (config.postgres?.sync && config.postgres.migrate) {
    throw new Error("postgres.sync drops every table and cannot be combined with postgres.migrate");
  }

  return {
    name: "link",
    setup(ctx) {
      const routes = ctx.define(points.routes, {
        cardinality: "list",
        description:
          "Routers mounted under a prefix; upper layers are mounted before link's own routes and may shadow them",
        schema: Joi.object({
          path: Joi.string()
            .pattern(/^\/[A-Za-z0-9\-/:_]*$/)
            .required(),
          router: Joi.func().required(),
          public: Joi.boolean().default(false),
        }),
      });

      const middleware = ctx.define(points.middleware, {
        cardinality: "keyed",
        description: "Middleware applied to every authenticated route, in contribution order",
        key: (item) => item.name,
        schema: Joi.object({
          name: Joi.string().required(),
          handler: Joi.func().required(),
        }),
      });

      const models = ctx.define(points.models, {
        cardinality: "keyed",
        description: "Sequelize models added to the shared database",
        key: (model) => model.name,
        schema: Joi.func().required(),
      });

      const seeds = ctx.define(points.seeds, {
        cardinality: "list",
        description:
          "Seed rows; Organization, Project, Permission and Settings rows are merged into link's own seeds",
        schema: Joi.object({
          model: Joi.string().required(),
          sequence: Joi.number().required(),
          seed: Joi.array().items(Joi.object().unknown()).required(),
        }),
        validate(handle) {
          const known = new Set([
            "Organization",
            "Project",
            "Permission",
            "Settings",
            ...models.items().map((model) => model.name),
          ]);
          const missing = handle
            .items()
            .map((item) => item.model)
            .filter((model) => !known.has(model));

          if (missing.length) {
            throw new Error(`seeds for unknown models: ${[...new Set(missing)].join(", ")}`);
          }
        },
      });

      const migrations = ctx.define(points.migrations, {
        cardinality: "list",
        description:
          "Schema migrations, applied in layer order when postgres.migrate is on and recorded as <layer>/<name>; a layer only changes its own tables",
        schema: Joi.object({
          name: Joi.string()
            .pattern(/^\d{4}-[a-z0-9-]+$/)
            .required(),
          up: Joi.func().required(),
          down: Joi.func(),
          adopt: Joi.func(),
        }),
        builtins: linkMigrations,
        validate: (handle) => validateMigrations(handle.contributions()),
      });

      ctx.open(
        seeding,
        "Seeding: internal(model) returns link's own Organization, Project, Permission and Settings rows; seeds(contributions) picks the contributed seed sets to insert, each tagged with the layer that contributed it",
      );

      ctx.open(
        google,
        "Google login: grant(grant) receives the signed-in user's profile and Google tokens (including the offline refresh token when project.google.offline is set) after every Google login; return false to send the user through Google's consent screen once more",
      );

      const events = ctx.define(points.events, {
        cardinality: "list",
        description: "Event bus subscriptions",
        schema: Joi.object({
          type: Joi.string()
            .pattern(/^[A-Z][A-Z0-9_]*$/)
            .required(),
          handler: Joi.func().required(),
        }),
      });

      const eventBus = ctx.define(points.eventBus, {
        cardinality: "single",
        description: "The event bus implementation; defaults to the link-express event client",
        schema: Joi.object({
          name: Joi.string().required(),
          init: Joi.func().required(),
          publish: Joi.func().required(),
          subscribe: Joi.func().required(),
          disconnect: Joi.func().required(),
        }),
        default: socketBus,
      });

      const navigation = ctx.define(points.navigation, {
        cardinality: "keyed",
        description: "Entries in the UI shell navigation",
        key: (item) => item.id,
        schema: Joi.object({
          id: Joi.string().required(),
          title: Joi.string().required(),
          path: Joi.string().required(),
          icon: Joi.string(),
          order: Joi.number().default(100),
        }),
      });

      let express: Application | undefined;
      let publicRouter: Router | undefined;
      let internalRoutes: Route[] = [];
      let sequelize: Sequelize | undefined;
      let server: http.Server | undefined;
      let connected = false;

      const open = async (name?: string): Promise<Database> => {
        if (!config.postgres) throw new Error("this app has no postgres configuration");

        const connection = createSequelize({
          uri: config.postgres.uri,
          debug: config.postgres.debug,
          models: [...internalModels, ...models.items()],
          database: name,
        });

        await (await import("../models")).init();

        return {
          sequelize: connection,
          migrator: () => createMigrator(connection, migrations.contributions(), ctx.log),
          owners: Object.fromEntries([
            ...Object.values(connection.models).map((model) => [String(model.getTableName()), "link"]),
            ...models.contributions().map(({ item, layer }) => [String(item.getTableName()), layer]),
          ]),
          names: (layer) =>
            migrations.contributions().flatMap((entry) => (entry.layer === layer ? [entry.item.name] : [])),
        };
      };

      expose(open);

      ctx.on("migrate", async () => {
        configModule.init(config as Config);

        const expressModule = await import("../express");
        express = expressModule.default;
        publicRouter = expressModule.publicRouter;
        internalRoutes = expressModule.internalRoutes();

        const logger = config.logger ? (await import("../logger")).default : console;

        let dynamodb: { docClient: import("@aws-sdk/lib-dynamodb").DynamoDBDocumentClient } | undefined;

        if (config.dynamodb) {
          dynamodb = { docClient: (await import("../dynamodb")).docClient };
        }

        if (config.postgres) {
          sequelize = createSequelize({
            uri: config.postgres.uri,
            debug: config.postgres.debug,
            models: [...internalModels, ...models.items()],
            metrics: config.metrics,
          });

          if (config.project) {
            await (await import("../models")).init();
          }
        }

        platform.setModules({
          express,
          publicRouter,
          postgres: sequelize ? { sequelize } : undefined,
          dynamodb,
          logger,
        });

        if (sequelize && config.postgres?.sync) {
          await sequelize.sync({ force: true });
        }

        if (sequelize && config.postgres?.migrate) {
          const applied = await createMigrator(sequelize, migrations.contributions(), ctx.log).up();
          ctx.log(applied.length ? `migrated: ${applied.join(", ")}` : "no pending migrations");
        } else if (sequelize && !config.postgres?.sync && migrations.items().length > 1) {
          ctx.log("migrations are not applied: postgres.migrate is off");
        }

        ctx.log(
          `database ready: ${models.items().length} contributed models${config.postgres?.sync ? ", synced" : ""}`,
        );
      });

      ctx.on("seed", async () => {
        if (!sequelize || !config.postgres?.sync) return;

        const selected = seeding.seeds(seeds.contributions());
        await seed(sequelize, { project: Boolean(config.project), seeds: selected });
        ctx.log(`seeded ${selected.length} of ${seeds.items().length} contributed seed sets`);
      });

      ctx.on("start", async () => {
        const bus = eventBus.value();

        if (config.event) {
          await bus.init(config.event);
          connected = true;
        }

        for (const { type, handler } of events.items()) {
          await bus.subscribe(type, handler);
        }

        for (const { handler } of middleware.items()) {
          express!.use(handler);
        }

        const mounted = [
          ...routes.contributions().map(({ item, layer }) => ({ route: item, layer })),
          ...internalRoutes.map((route) => ({ route, layer: "link" })),
        ];

        const owners = new Map<string, string>();

        for (const { route, layer } of mounted) {
          (route.public ? publicRouter! : express!).use(route.path, route.router);

          for (const signature of signatures(route)) {
            const owner = owners.get(signature);

            if (owner && owner !== layer) {
              ctx.log(`${signature}: ${owner} shadows ${layer}`);
            } else {
              owners.set(signature, layer);
            }
          }
        }

        express!.get("/shell/navigation", (_req, res) => {
          res.json(
            navigation
              .contributions()
              .map(({ layer, item }) => ({ ...item, layer }))
              .sort((a, b) => (a.order ?? 100) - (b.order ?? 100)),
          );
        });

        express!.get("/shell/extensions", (_req, res) => {
          res.json(ctx.describe());
        });

        express!.use((_req, res) => res.status(404).end());
        express!.use(error.handle);

        ctx.log(
          `mounted ${mounted.length} routers, ${middleware.items().length} middleware, ${events.items().length} subscriptions on ${bus.name}`,
        );
      });

      ctx.on("ready", () => {
        if (config.server?.listen === false) return;

        const port = config.server?.port ?? Number(process.env.PORT ?? 4000);

        return new Promise<void>((resolve, reject) => {
          server = http.createServer(express);
          server.once("error", reject);
          server.listen(port, () => {
            ctx.log(`listening on :${port} (${ctx.describe().path.join(" → ")})`);
            resolve();
          });
        });
      });

      ctx.on("drain", () => {
        return new Promise<void>((resolve) => {
          if (!server) return resolve();
          server.close(() => resolve());
          server.closeIdleConnections();
        });
      });

      ctx.on("stop", async () => {
        if (connected) await eventBus.value().disconnect();
        await sequelize?.close();
        ctx.log("stopped");
      });
    },
  };
}

export { database, google, init, migrate, MigrationFailure, migrations, points, release, run, seeding };
export type { Database, MigrateOptions };
export type { Migration, MigrationContext, Migrator, Schema } from "../migrations";
export type { GoogleGrant, GoogleProfile } from "../lib/google";
export type { EventBus, LinkConfig, Middleware, NavItem, Route, Subscription };
export * from "../kernel";
