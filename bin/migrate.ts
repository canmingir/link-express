#!/usr/bin/env bun

const fs = require("fs");
const path = require("path");
const link = require("../dist/src/link");
const { request } = require("../dist/src/link/migrate");

const args = process.argv.slice(2);
const flag = args.indexOf("--layer");
const [, layer] = flag === -1 ? [] : args.splice(flag, 2);

const app = fs.realpathSync(process.cwd());
const own = app === fs.realpathSync(path.join(__dirname, ".."));

async function main() {
  if (own) {
    if (!process.env.PG) throw new Error("set PG to a local Postgres server");

    request({ args, options: { directory: path.join(app, "src/migrations/link"), types: "../types" } });
    return link.init({ project: { name: "link" }, postgres: { uri: process.env.PG } }).then(link.run);
  }

  const server = ["server.ts", "server.js"].map((file) => path.join(app, file)).find((file) => fs.existsSync(file));
  if (!server) throw new Error(`no server.ts in ${app}, run this in the folder of the app`);

  request({ args, options: { directory: path.join(app, "src/migrations"), layer } });
  await import(server);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
