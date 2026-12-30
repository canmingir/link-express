import type { Migration } from "../types";

const baseline: Migration = {
  name: "0001-baseline",
  up: ({ query }) =>
    query(`
      CREATE TABLE "Organization" (
        id UUID PRIMARY KEY,
        name VARCHAR(255) NOT NULL
      );

      CREATE TABLE "Project" (
        id UUID PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        icon VARCHAR(255) NOT NULL,
        description VARCHAR(255),
        type VARCHAR(255),
        organization_id UUID REFERENCES "Organization" (id) ON UPDATE CASCADE ON DELETE SET NULL,
        coach VARCHAR(255)
      );

      CREATE TABLE "Permission" (
        id UUID PRIMARY KEY,
        app_id UUID NOT NULL,
        organization_id UUID NOT NULL REFERENCES "Organization" (id) ON UPDATE CASCADE ON DELETE CASCADE,
        project_id UUID NOT NULL REFERENCES "Project" (id) ON UPDATE CASCADE ON DELETE CASCADE,
        user_id VARCHAR(255) NOT NULL,
        role VARCHAR(255) NOT NULL
      );

      CREATE TABLE "Settings" (
        id UUID PRIMARY KEY,
        project_id UUID NOT NULL,
        settings JSONB NOT NULL
      );

      CREATE TABLE "Notebook" (
        id UUID PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        path VARCHAR(255) NOT NULL DEFAULT '',
        team_id UUID,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL
      );
      CREATE UNIQUE INDEX notebook_team_id_path_title ON "Notebook" (team_id, path, title);

      CREATE TYPE "enum_NotebookBlock_type" AS ENUM ('CODE', 'TEXT');
      CREATE TABLE "NotebookBlock" (
        id UUID PRIMARY KEY,
        notebook_id UUID NOT NULL REFERENCES "Notebook" (id) ON UPDATE CASCADE ON DELETE CASCADE,
        type "enum_NotebookBlock_type" NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        "order" INTEGER NOT NULL DEFAULT 0,
        team_id UUID,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL
      );
    `),
};

export default baseline;
