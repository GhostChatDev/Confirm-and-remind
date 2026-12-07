// Cron authentication for /api/cron/reminders. Constant-time compare; 401 on any mismatch.
import { timingSafeEqual } from 'node:crypto';

/** True only when the request carries the exact CRON_SECRET, as "Authorization: Bearer <secret>"
 *  or "x-cron-secret: <secret>". Missing secret configuration always fails closed. */
export function cronAuthorized(headerValue: string | null, secret: string | undefined): boolean {
  if (!secret) return false;
  const given = (headerValue || '').replace(/^Bearer\s+/i, '');
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}
