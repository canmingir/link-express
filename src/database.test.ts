import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createServer } from "node:net";
import { createSequelize } from "./database";
import { createMigrator } from "./migrations";

const { PG, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN } = process.env;
const original = { PG, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN };

beforeEach(() => {
  delete process.env.PG;
  delete process.env.AWS_SESSION_TOKEN;
  process.env.AWS_ACCESS_KEY_ID = "AKIATEST";
  process.env.AWS_SECRET_ACCESS_KEY = "secret";
});

afterAll(() => {
  for (const [name, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

// A server that asks for the password in clear text, records it and refuses the login.
async function passwords(work: (port: number) => Promise<void>): Promise<string[]> {
  const received: string[] = [];

  const server = createServer((socket) => {
    let started = false;
    socket.on("error", () => {});
    socket.on("data", (data) => {
      if (!started) {
        started = true;
        socket.write(Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 3]));
      } else if (data[0] === 0x70) {
        received.push(data.toString("utf8", 5, data.length - 1));
        socket.end();
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  try {
    await work((server.address() as { port: number }).port);
  } finally {
    server.close();
  }

  return received;
}

const iam = { region: "us-east-1" };

describe("postgres.iam", () => {
  test("every connection sends a new token for the host and user of the uri", async () => {
    let address = "";

    const sent = await passwords(async (port) => {
      address = `127.0.0.1:${port}`;
      const sequelize = createSequelize({ uri: `postgres://app@${address}/app`, iam, models: [] });
      await expect(sequelize.authenticate()).rejects.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 1100));
      await expect(sequelize.authenticate()).rejects.toThrow();
      await sequelize.close();
    });

    expect(sent).toHaveLength(2);
    expect(sent[0]).not.toBe(sent[1]);

    for (const token of sent) {
      const url = new URL(`https://${token}`);
      expect(url.host).toBe(address);
      expect(url.searchParams.get("Action")).toBe("connect");
      expect(url.searchParams.get("DBUser")).toBe("app");
      expect(url.searchParams.get("X-Amz-Credential")).toContain("/us-east-1/rds-db/");
      expect(url.searchParams.get("X-Amz-Signature")).toBeTruthy();
    }
  });

  test("the connection that holds the migration lock sends a token too", async () => {
    const sent = await passwords(async (port) => {
      const sequelize = createSequelize({ uri: `postgres://app@127.0.0.1:${port}/app`, iam, models: [] });
      await expect(createMigrator(sequelize, []).up()).rejects.toThrow();
      await sequelize.close();
    });

    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("Action=connect&DBUser=app");
  });

  test("without it the password of the uri is used", async () => {
    const sent = await passwords(async (port) => {
      const sequelize = createSequelize({ uri: `postgres://app:fixed@127.0.0.1:${port}/app`, models: [] });
      await expect(sequelize.authenticate()).rejects.toThrow();
      await sequelize.close();
    });

    expect(sent).toEqual(["fixed"]);
  });

  test("PG keeps its own password", async () => {
    const sent = await passwords(async (port) => {
      process.env.PG = `postgres://local:local@127.0.0.1:${port}/app`;
      const sequelize = createSequelize({ uri: "postgres://app@rds.example.com/app", iam, models: [] });
      await expect(sequelize.authenticate()).rejects.toThrow();
      await sequelize.close();
    });

    expect(sent).toEqual(["local"]);
  });
});
