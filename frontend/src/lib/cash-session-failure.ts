/** Shift-close refusals that carry their own message, keyed by the display code
 *  the cash-session route answers with (main/routes/cash-sessions.ts). */
export type CashSessionCloseErrorKey = 'shiftCloseOwnerRequired';

export function cashSessionCloseErrorKey(payload: unknown): CashSessionCloseErrorKey | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as { display_code?: unknown; code?: unknown };
  const code =
    typeof record.display_code === 'string'
      ? record.display_code
      : typeof record.code === 'string'
        ? record.code
        : null;
  if (code === 'session_owner_required') return 'shiftCloseOwnerRequired';
  return null;
}

/** Fail-closed POS shift-open predicate: loading, errored, or missing sessions
 *  are never treated as open. */
export function isPosShiftOpen(state: {
  loading: boolean;
  error: string | null;
  session: unknown;
}): boolean {
  return !state.loading && !state.error && Boolean(state.session);
}

/** Returns true when an Axios/API error or payload carries `cash_session_required`. */
export function isCashSessionRequiredError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const maybeAxios = err as {
    response?: { status?: unknown; data?: unknown };
    code?: unknown;
    display_code?: unknown;
  };
  const payload =
    maybeAxios.response && typeof maybeAxios.response.data === 'object' && maybeAxios.response.data
      ? (maybeAxios.response.data as { code?: unknown; display_code?: unknown })
      : maybeAxios;
  return (
    payload.display_code === 'cash_session_required' || payload.code === 'cash_session_required'
  );
}
