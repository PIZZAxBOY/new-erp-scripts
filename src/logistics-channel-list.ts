import {
  listArgs,
  queryList,
  type ArgSpec,
  type QueryPageResult,
  type QueryPagesOptions,
} from './query.ts';

export const args: ArgSpec[] = listArgs;

export async function main(options: QueryPagesOptions = {}): Promise<QueryPageResult> {
  return queryList('/logistics/initial-channel/index', {}, options);
}
