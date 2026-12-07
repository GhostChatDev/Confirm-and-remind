// Time-zone conversion for the delivery slice (README bug fix, server side).
// A task saved as "9:00 AM Montreal" must fire at 9:00 AM Montreal, not 9:00 UTC.
// due_at is stored ONLY as a UTC instant; the Settings zone is used once, here, at save time.
// No dependencies: Intl (ICU) ships with Node 22 and every modern browser.

const cache = new Map<string, Intl.DateTimeFormat>();

function fmt(tz: string): Intl.DateTimeFormat {
  let f = cache.get(tz);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone: tz, hourCycle: 'h23',
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
      });
    } catch {
      throw new RangeError('Unknown time zone: ' + tz);
    }
    cache.set(tz, f);
  }
  return f;
}

/** What wall-clock time does the instant `utcMs` show in `tz`? */
function wallAt(utcMs: number, tz: string): number {
  const parts = fmt(tz).formatToParts(new Date(utcMs));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
}

export function isValidTimeZone(tz: string): boolean {
  try { fmt(tz); return true; } catch { return false; }
}

/**
 * Convert a wall-clock date/time in `tz` (e.g. 2026-03-08 09:00 in America/Toronto)
 * to the UTC instant, DST-safe. Returns an ISO string with milliseconds.
 *
 * - Nonexistent local times (spring-forward gap): the instant one offset-step later
 *   is used, so 02:30 on a spring-forward day lands at 03:30 local (never silently UTC).
 * - Ambiguous local times (fall-back): the FIRST (earlier) occurrence is used.
 */
export function zonedWallTimeToUtcIso(
  tz: string,
  year: number, month: number, day: number,
  hour = 0, minute = 0, second = 0,
): string {
  if (![year, month, day, hour, minute, second].every(Number.isInteger)) throw new RangeError('Invalid date/time parts');
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
    throw new RangeError('Invalid date/time parts');
  }
  const want = Date.UTC(year, month - 1, day, hour, minute, second);
  // The zone's offset at two nearby instants, each corrected once.
  const offsetAt = (t: number) => wallAt(t, tz) - t;
  const dayMs = 24 * 3600 * 1000;
  const c1 = want - offsetAt(want - dayMs);
  const c2 = want - offsetAt(want + dayMs);
  // Valid wall time: a candidate shows exactly the requested local time. When the time
  // is ambiguous (fall-back), two candidates match — take the earlier instant.
  const exact = [c1, c2].filter((c) => wallAt(c, tz) === want).sort((a, b) => a - b);
  if (exact.length) return new Date(exact[0]).toISOString();
  // Nonexistent wall time (spring-forward gap): take the candidate whose local time is
  // AFTER the requested one, so 02:30 becomes 03:30 local. Never silently treat it as UTC.
  const forward = [c1, c2].filter((c) => wallAt(c, tz) > want).sort((a, b) => a - b);
  if (!forward.length) throw new RangeError('Cannot resolve local time');
  return new Date(forward[0]).toISOString();
}

/** Convenience: "YYYY-MM-DD" + "HH:MM" (what date/time inputs produce) → UTC ISO. */
export function localDateTimeToUtcIso(tz: string, date: string, time: string): string {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const t = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(time);
  if (!d || !t) throw new RangeError('Expected YYYY-MM-DD and HH:MM');
  return zonedWallTimeToUtcIso(tz, Number(d[1]), Number(d[2]), Number(d[3]), Number(t[1]), Number(t[2]), t[3] ? Number(t[3]) : 0);
}
