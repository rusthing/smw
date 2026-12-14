import { SmwApiError } from '../api/client';

export function errorText(cause: unknown): string {
  return cause instanceof SmwApiError
    ? `${cause.code}: ${cause.message}`
    : cause instanceof Error ? cause.message : String(cause);
}
