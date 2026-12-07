// The README time-zone bug: inputs must honour the Settings zone.
// "9:00 AM Montreal" fires at 9:00 AM Montreal, in winter AND summer (DST).
import { describe, expect, it } from 'vitest';
import { isValidTimeZone, zonedTimeToUtc, zonedTimeToUtcIso } from '../lib/tz';

describe('Settings-zone wall time -> UTC at save', () => {
  it('9:00 AM Montreal in January (EST, UTC-5) -> 14:00 UTC', () => {
    expect(zonedTimeToUtcIso({ year: 2026, month: 1, day: 15, hour: 9, minute: 0 }, 'America/Toronto'))
      .toBe('2026-01-15T14:00:00.000Z');
  });

  it('9:00 AM Montreal in July (EDT, UTC-4) -> 13:00 UTC (DST handled)', () => {
    expect(zonedTimeToUtcIso({ year: 2026, month: 7, day: 15, hour: 9, minute: 0 }, 'America/Toronto'))
      .toBe('2026-07-15T13:00:00.000Z');
  });

  it('same wall time, different zones -> different UTC instants', () => {
    const wall = { year: 2026, month: 3, day: 20, hour: 9, minute: 0 };
    const montreal = zonedTimeToUtcIso(wall, 'America/Toronto');
    const manila = zonedTimeToUtcIso(wall, 'Asia/Manila');
    expect(montreal).toBe('2026-03-20T13:00:00.000Z'); // EDT already in effect
    expect(manila).toBe('2026-03-20T01:00:00.000Z');
    expect(montreal).not.toBe(manila);
  });

  it('half-hour offset zone: 9:00 AM St. John\'s (UTC-3:30) -> 12:30 UTC', () => {
    expect(zonedTimeToUtcIso({ year: 2026, month: 1, day: 15, hour: 9, minute: 0 }, 'America/St_Johns'))
      .toBe('2026-01-15T12:30:00.000Z');
  });

  it('spring-forward gap (2:30 AM does not exist) resolves just after the gap', () => {
    // 2026-03-08: America/Toronto jumps 02:00 -> 03:00.
    const d = zonedTimeToUtc({ year: 2026, month: 3, day: 8, hour: 2, minute: 30 }, 'America/Toronto');
    expect(d.toISOString()).toBe('2026-03-08T07:00:00.000Z'); // 3:00 AM EDT
  });

  it('fall-back fold (1:30 AM happens twice) picks the first occurrence', () => {
    // 2026-11-01: America/Toronto repeats 01:00-02:00.
    const d = zonedTimeToUtc({ year: 2026, month: 11, day: 1, hour: 1, minute: 30 }, 'America/Toronto');
    expect(d.toISOString()).toBe('2026-11-01T05:30:00.000Z'); // EDT, the earlier one
  });

  it('UTC passes through unchanged', () => {
    expect(zonedTimeToUtcIso({ year: 2026, month: 6, day: 1, hour: 9, minute: 0 }, 'UTC'))
      .toBe('2026-06-01T09:00:00.000Z');
  });

  it('rejects an unknown zone and impossible times', () => {
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
    expect(() => zonedTimeToUtc({ year: 2026, month: 1, day: 1, hour: 9, minute: 0 }, 'Mars/Olympus')).toThrow(RangeError);
    expect(() => zonedTimeToUtc({ year: 2026, month: 13, day: 1, hour: 9, minute: 0 }, 'UTC')).toThrow(RangeError);
    expect(() => zonedTimeToUtc({ year: 2026, month: 1, day: 1, hour: 25, minute: 0 }, 'UTC')).toThrow(RangeError);
  });
});
