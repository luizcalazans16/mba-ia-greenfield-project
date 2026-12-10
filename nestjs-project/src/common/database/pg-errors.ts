import { QueryFailedError } from 'typeorm';

const PG_UNIQUE_VIOLATION = '23505';

interface PgDriverError {
  code?: string;
  detail?: string;
}

export function isUniqueViolation(err: unknown, column?: string): boolean {
  if (!(err instanceof QueryFailedError)) return false;
  const { code, detail } = err as QueryFailedError & PgDriverError;
  if (code !== PG_UNIQUE_VIOLATION) return false;
  return column === undefined || (detail ?? '').includes(`(${column})`);
}
