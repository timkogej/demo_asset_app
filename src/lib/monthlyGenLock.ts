// Monthly generation must not be triggered twice within a minute. The start
// time is kept in localStorage so the lock also survives switching between
// Dashboard and Invoices, a page reload and a second tab.
const STORAGE_KEY = 'fleetinvoice_monthly_gen_started_at';
const LOCK_MS = 60000;

/** Milliseconds until monthly generation may be started again (0 = free). */
export function monthlyGenLockRemaining(): number {
  const startedAt = Number(localStorage.getItem(STORAGE_KEY));
  if (!startedAt) return 0;
  return Math.min(LOCK_MS, Math.max(0, startedAt + LOCK_MS - Date.now()));
}

export function markMonthlyGenStarted(): void {
  localStorage.setItem(STORAGE_KEY, String(Date.now()));
}
