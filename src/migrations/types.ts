import type { QueryOptions } from "sequelize";

export interface MigrationContext {
  query<T = Record<string, unknown>>(
    sql: string,
    options?: Pick<QueryOptions, "bind" | "replacements">,
  ): Promise<T[]>;
}

export interface Migration {
  name: string;
  up(context: MigrationContext): Promise<unknown>;
  down?(context: MigrationContext): Promise<unknown>;
  adopt?(context: MigrationContext): Promise<unknown>;
}
