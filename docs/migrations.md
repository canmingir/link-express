# Migrations

Each layer owns the migrations of its own tables. Apps above it get them with the new version.

## Changing a model

1. Change the model.
2. Run `generate <name>`. It compares the models with the migrations, writes `NNNN-<name>.ts` with `up` and `down`, and
   updates the list in `index.ts`.
3. Read the SQL and the warnings. A renamed column is seen as one deleted and one added, which loses its data: use
   `RENAME COLUMN` instead. Data that has to be moved is written by hand.

`generate` and `check` work in a temporary database on the configured server, which has to be local. They run the
migrations there in a schema of their own, one transaction each, and try the generated SQL before it is written. `generate` refuses changes to the tables of a lower layer, and changes it cannot
write, such as removing an enum value. A new enum value cannot be used in the migration that adds it, for example as a
default: generate the value first, then change the default and generate again.

The server is `postgres.uri` in the app's own config, or `PG` when it is set. link-express is not an app and has no such
config, so for its own tables: `PG=postgres://... bun run migrate generate <name>`.

## Setup in an app

```ts
import migrations from "./migrations";

link.migrations(ctx, migrations);
```

```ts
link
  .init(config)
  .then((app) => app.use(layer))
  .then((app) => link.migrate(app, { directory: `${import.meta.dir}/../src/migrations` }));
```

Without migrations yet, `generate baseline` writes the first one. Extensions are not generated, add them by hand.

## Rules

- Adding is safe. Remove or rename in two steps: add the new one, let every app move to it, then remove the old one in
  the next major version. A successful migration does not mean the code above is ready for it.
- A migration does not rely on another layer's columns other than `id`. An empty database runs all of link's migrations
  before the next layer's, an existing one runs them in the order they were released.
- A column added to another layer's table has a prefix and is nullable or has a default. A layer does not drop and
  recreate a table.
- Every app tests its migrations in CI on an empty database and on an old one.

## At startup

With `postgres.migrate: true`, pending migrations run at startup, layer by layer from the bottom up, before any other
`migrate` hook. They are recorded in `LinkMigration` as `<layer>/<name>`. It is off by default, needs Postgres and
cannot be combined with `postgres.sync`, which drops every table and the records with them.

- Each migration runs in its own transaction. If one fails, it is rolled back and the app does not start.
- Only one instance migrates at a time; the others wait.
- A migration waits at most 5 seconds for a locked table, so that it does not block the queries behind it, then fails as
  above. One that needs longer sets its own: `SET LOCAL lock_timeout = '30s'`.
- `query` always uses the migration's transaction. Statements that Postgres refuses in a transaction, such as
  `CREATE INDEX CONCURRENTLY`, cannot be used.
- A layer only changes its own tables, and never edits a migration that has been released.
- Do not put a schema such as `public.` before a name: `generate`, `check` and `baseline` run the SQL in another one.
- Use SQL, not models or `sync()`: those follow the latest code, not the schema at that point.

## Commands

`link.migrate(app)` runs the command given on the command line for an app that was not started. `PG` overrides
`postgres.uri` here too; the command prints the server it uses.

| Command           |                                                   |
| ----------------- | ------------------------------------------------- |
| `generate <name>` | Writes a migration for the changes in the models  |
| `check`           | Fails when the models do not match the migrations |
| `status`          | Lists the migrations and whether they are applied |
| `up`              | Applies the pending ones                          |
| `down`            | Reverts the last one, if it has a `down`          |
| `baseline`        | Marks an existing database, see below             |

## Databases from before migrations

A layer's first migration, `0001-baseline`, creates the schema it had when it started using migrations. A database that
has tables of a baseline but no records is never marked by itself: the app stops. `baseline` builds the baselines in a temporary
schema, compares them with the database and marks them only if they match. Otherwise it lists the differences and changes
nothing.

A baseline can have an `adopt` for differences that are known to exist in older databases. It runs before the comparison
and is undone if other differences remain.
