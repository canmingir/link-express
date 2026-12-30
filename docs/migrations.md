# Migrations

Migrations change the database schema when a model changes. Each layer owns the migrations of its own tables and ships
them in its package. The app at the top runs all of them when it starts.

- [How it works](#how-it-works)
- [Set up a layer or an app](#set-up-a-layer-or-an-app)
- [Change a model](#change-a-model)
- [Common changes](#common-changes)
- [Adopt an existing database](#adopt-an-existing-database)
- [Commands](#commands)
- [Rules](#rules)
- [Errors and what to do](#errors-and-what-to-do)

## How it works

Take an app with the layers `link → nuc → greycollar`. Its database gets the migrations of all three:

```
link/0001-baseline
nuc/0001-baseline
nuc/0002-add-task-priority
greycollar/0001-baseline
```

`Task` belongs to nuc, so its migration is written in nuc. greycollar gets it by upgrading nuc and writes nothing.

With `postgres.migrate: true`, the app does this at startup, before any other `migrate` hook:

1. It takes a lock. Other instances that start at the same time wait for it.
2. It reads the applied migrations from the `LinkMigration` table.
3. It runs the pending ones, from the bottom layer up. Each runs in its own transaction, together with its record.
4. If one fails, that one is rolled back, the ones before it stay, and the app does not start.

A migration waits at most 5 seconds for a locked table, so that it does not block the queries behind it, and then fails.

`postgres.migrate` is off by default and needs Postgres; the tests run on versions 14 and 17. It cannot be combined with
`postgres.sync`, which drops every table and the migration records with them. It needs `link.init`; `platform.init` does
not run migrations.

## Set up a layer or an app

1. Add `scripts/migrate.ts`. Use the layers in the same order as the app, with your own layer last:

   ```ts
   import * as link from "@canmingir/link-express/link";
   import config from "../config";
   import layer from "../src/layer";

   link
     .init(config)
     .then((app) => app.use(layer))
     .then((app) => link.migrate(app, { directory: `${import.meta.dir}/../src/migrations` }))
     .then(() => process.exit(0))
     .catch((error) => {
       console.error(error.message);
       process.exit(1);
     });
   ```

   and `"migrate": "bun scripts/migrate.ts"` to the scripts in `package.json`.

2. Write the first migration, with a local Postgres running:

   ```bash
   bun run migrate generate baseline
   ```

   It creates every table of the layer. It has no `down`, which would drop all of them. Add extensions by hand.

3. Contribute the migrations in the `setup` of the layer:

   ```ts
   import migrations from "./migrations";

   link.migrations(ctx, migrations);
   ```

   `generate` keeps the list in `migrations/index.ts` up to date, so this line does not change again.

4. Set `postgres.migrate: true` in the config of the app. A database that already has tables has to be
   [adopted](#adopt-an-existing-database) first.

5. Run `bun run migrate check` in CI. It fails when someone changes a model and forgets the migration.

If the config does not point to Postgres, for example because development uses SQLite, set the server with `PG`:

```bash
PG=postgres://postgres:password@localhost:5432/postgres bun run migrate generate baseline
```

## Change a model

1. Change the model in the repository that owns the table.
2. Generate the migration:

   ```bash
   bun run migrate generate add-task-priority
   ```

3. Read the SQL and the warnings. The warnings are only printed, not written to the file.
4. Commit the model and the migration together, then release the package.
5. In the layers and apps above, upgrade the package. They write no migration.

The file looks like this:

```ts
import type { Migration } from "@canmingir/link-express/link";

const migration: Migration = {
  name: "0002-add-task-priority",
  up: ({ query }) =>
    query(`
      ALTER TABLE "Task" ADD COLUMN "priority" integer DEFAULT 0 NOT NULL;
    `),
  down: ({ query }) =>
    query(`
      ALTER TABLE "Task" DROP COLUMN "priority";
    `),
};

export default migration;
```

You can edit it until it is released. Run `bun run migrate check` afterwards.

`generate` and `check` create a temporary database on the configured server, compare the models with the migrations there
and delete it. Your own database is not touched. They only run on a local server.

## Common changes

### Rename a column

`generate` sees a deleted and an added column, which loses the data. When all code moves at once, replace its SQL with:

```sql
ALTER TABLE "Channel" RENAME COLUMN channel_code TO code;
```

When other layers still use the old name, do it in two releases. First add the new column, copy the values and write to
both. Remove the old column in the next major version, after every app has moved.

### Add a required column

Without a default, this fails on a table that has rows. Edit the generated SQL:

```sql
ALTER TABLE "Task" ADD COLUMN owner VARCHAR(255);
UPDATE "Task" SET owner = 'unknown';
ALTER TABLE "Task" ALTER COLUMN owner SET NOT NULL;
```

### Add an enum value

`generate` writes it. The value cannot be used in the same migration, for example as a default: generate the value first,
then change the default and generate again. Removing or reordering values is written by hand.

### Add rows

Seeds only run with `postgres.sync`. Rows that a migrated database needs go into a migration as an `INSERT`. Create an
empty file by copying an earlier migration, give it the next number and add it to `migrations/index.ts`.

### Add data to another layer's table

`generate` refuses to change the table of a lower layer. In order of preference:

1. Add the column in the layer that owns the table, if it is useful there too.
2. Create your own table that references it.
3. Write the migration by hand. Give the column a prefix, such as `greycollar_priority`, and make it nullable or give it
   a default, so that it does not collide with a later column of the owner.

## Adopt an existing database

A database that has the app's tables but no records is never changed by itself: the app stops. Mark it once per
environment:

1. Back up the database.
2. Make sure its schema is the one that the `0001-baseline` migrations create.
3. Deploy the new version without `postgres.migrate`.
4. Run `bun run migrate baseline` in that environment.
5. Set `postgres.migrate: true` and restart.

`baseline` builds the baselines in a temporary schema, compares them with the database and marks them only if they match.
Otherwise it lists the differences and changes nothing. Later migrations stay pending and run at the next start. Tables
that no layer owns are left as they are.

If older databases are known to differ, give the baseline an `adopt`. It runs before the comparison and is undone if other
differences remain:

```ts
adopt: ({ query }) => query(`ALTER TABLE IF EXISTS "TwinNote" ALTER COLUMN question DROP DEFAULT`),
```

## Commands

| Command           | What it does                                      | Database             |
| ----------------- | ------------------------------------------------- | -------------------- |
| `generate <name>` | Writes a migration for the changes in the models  | temporary, local     |
| `check`           | Fails when the models do not match the migrations | temporary, local     |
| `status`          | Lists the migrations and whether they are applied | configured, reads    |
| `up`              | Applies the pending ones                          | configured, **changes it** |
| `down`            | Reverts the last one, if it has a `down`          | configured, **changes it** |
| `baseline`        | Marks an existing database                        | configured, **changes it** |

`PG` overrides `postgres.uri` in all of them. The command prints the server it uses.

`down` is for development. It does not bring back deleted data, and it deletes the data of a column that `up` added. In
production, fix a mistake with a new migration.

link-express is not an app and has no config, so its own tables always need `PG`:

```bash
PG=postgres://... bun run migrate generate <name>
```

## Rules

- Never edit a migration that has been released. This is not detected: databases that ran it keep the old result.
- A layer only changes its own tables, and does not rely on another layer's columns other than `id`. An empty database
  runs all of a lower layer's migrations before the next layer's; an existing one runs them in the order of release.
- Adding is safe. Remove in two steps, as with a rename.
- Use SQL, not models or `sync()`. Those follow the latest code, not the schema at that point.
- Do not put a schema such as `public.` before a name. `generate`, `check` and `baseline` run the SQL in another one.
- Do not use statements that Postgres refuses in a transaction, such as `CREATE INDEX CONCURRENTLY`.
- Names are `NNNN-name` and ascend within a layer.
- Every app tests its migrations in CI on an empty database and on an old one.

## Errors and what to do

| Message                                                    | What to do                                                                        |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `… of the app's tables … but no migration records`         | [Adopt the database](#adopt-an-existing-database)                                 |
| `the database does not match the baseline`                 | Fix the listed differences or add an `adopt`, then run `baseline` again           |
| `the migrations do not produce the schema of the models`   | Run `generate`                                                                    |
| `these tables belong to a layer below …`                   | [Change them in that layer](#add-data-to-another-layers-table)                    |
| `these changes have to be written by hand`                 | Write the migration yourself, then run `check`                                    |
| `Postgres refuses the generated SQL`                       | Same; the message has the reason and the SQL                                      |
| `only runs on a local Postgres`                            | Point `PG` to a local server                                                      |
| `canceling statement due to lock timeout`                  | Start the app again. If the table is always busy, put `SET LOCAL lock_timeout = '30s';` first in the migration |
| `migrations are not applied: postgres.migrate is off`      | Set `postgres.migrate: true`                                                      |
| `waiting for another instance to finish migrating`         | Nothing, it continues when the other one is done                                  |
