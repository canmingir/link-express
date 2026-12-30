import path from "path";
import * as link from "../dist/src/link";

if (!process.env.PG) throw new Error("set PG to a local Postgres server");

link
  .init({ project: { name: "link", version: "1.0.0" }, postgres: { uri: process.env.PG } })
  .then((app) => link.migrate(app, { directory: path.join(__dirname, "../src/migrations/link"), types: "../types" }))
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
