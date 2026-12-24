import type { FindOptions, Model, ModelStatic } from "sequelize";

async function paginate<T extends Model>(
  model: ModelStatic<T>,
  findOptions: FindOptions<T> = {},
  {
    page = 1,
    limit = 10,
  }: {
    page?: number;
    limit?: number;
  } = {},
): Promise<{
  items: T[];
  total: number;
  page: number;
  limit: number;
}> {
  const { rows, count } = await model.findAndCountAll({
    ...findOptions,
    limit,
    offset: (page - 1) * limit,
  } as FindOptions<T>);

  return { items: rows, total: count, page, limit };
}

export { paginate };
