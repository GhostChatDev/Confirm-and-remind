// Settings time zone -> UTC, once, at save time (the README time-zone bug fix).
// A task saved as "9:00 AM Montreal" must fire at 9:00 AM Montreal, not 9:00 UTC.
// DST-safe: the offset is computed for the actual date via Intl, then re-checked,
// so spring-forward gaps and fall-back folds resolve deterministically.

const fmtCache = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = fmtCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    fmtCache.set(timeZone, f);
  }
  return f;
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

/** What wall-clock time the zone shows at a given instant. */
function wallAt(instantMs: number, timeZone: string): number {
  const parts = formatter(timeZone).formatToParts(new Date(instantMs));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
}

export type WallTime = { year: number; month: number; day: number; hour: number; minute: number };

/**
 * Convert a wall-clock time in the user's Settings zone to the exact UTC instant.
 * Throws RangeError on an invalid zone or impossible date. A time skipped by a
 * spring-forward gap maps to the first valid instant after the gap; an ambiguous
 * fall-back time maps to the earlier (first) occurrence.
 */
export function zonedTimeToUtc(wall: WallTime, timeZone: string): Date {
  if (!isValidTimeZone(timeZone)) throw new RangeError(`Unknown time zone: ${timeZone}`);
  const { year, month, day, hour, minute } = wall;
  if (
    !Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day) ||
    !Number.isInteger(hour) || !Number.isInteger(minute) ||
    month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59
  ) throw new RangeError('Invalid wall-clock time');
  const target = Date.UTC(year, month - 1, day, hour, minute, 0);
  // First guess: pretend the wall time is UTC, correct by the zone's offset there.
  let guess = target - (wallAt(target, timeZone) - target);
  // Re-check at the guessed instant (offset can differ across a DST boundary).
  const diff = wallAt(guess, timeZone) - target;
  if (diff !== 0) {
    const corrected = guess - diff;
    if (wallAt(corrected, timeZone) === target) {
      guess = corrected;
    } else if (wallAt(guess, timeZone) !== target) {
      // Neither candidate shows the requested wall time: it falls in a
      // spring-forward gap. Find the transition between the two candidates
      // (where the zone's offset changes) and use that exact instant —
      // the first valid moment after the gap.
      let lo = Math.min(guess, corrected);
      let hi = Math.max(guess, corrected);
      const offHi = wallAt(hi, timeZone) - hi;
      while (hi - lo > 1000) {
        const mid = Math.floor((lo + hi) / 2);
        if (wallAt(mid, timeZone) - mid === offHi) hi = mid;
        else lo = mid;
      }
      guess = hi;
    }
  }
  const out = new Date(guess);
  if (Number.isNaN(out.getTime())) throw new RangeError('Invalid date');
  return out;
}

/** Convenience: ISO string in UTC, ready for delivery_tasks.due_at. */
export function zonedTimeToUtcIso(wall: WallTime, timeZone: string): string {
  return zonedTimeToUtc(wall, timeZone).toISOString();
}
