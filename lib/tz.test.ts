import { describe, it, expect } from 'vitest';
import { zonedWallTimeToUtcIso, localDateTimeToUtcIso, isValidTimeZone } from './tz';

describe('Settings-zone wall time → UTC (README time-zone bug)', () => {
  it('9:00 AM Montreal in winter fires at 14:00 UTC, not 09:00 UTC', () => {
    expect(localDateTimeToUtcIso('America/Toronto', '2026-01-15', '09:00')).toBe('2026-01-15T14:00:00.000Z');
  });
  it('9:00 AM Montreal in summer (EDT) fires at 13:00 UTC', () => {
    expect(localDateTimeToUtcIso('America/Toronto', '2026-07-15', '09:00')).toBe('2026-07-15T13:00:00.000Z');
  });
  it('same wall time across the spring-forward boundary keeps local 9:00', () => {
    // DST starts 2026-03-08 in America/Toronto.
    expect(localDateTimeToUtcIso('America/Toronto', '2026-03-07', '09:00')).toBe('2026-03-07T14:00:00.000Z');
    expect(localDateTimeToUtcIso('America/Toronto', '2026-03-09', '09:00')).toBe('2026-03-09T13:00:00.000Z');
  });
  it('nonexistent gap time (02:30 on spring-forward day) moves forward, never to UTC', () => {
    const iso = localDateTimeToUtcIso('America/Toronto', '2026-03-08', '02:30');
    // 02:30 EST would be 07:30 UTC; after the jump the instant is 07:30 UTC = 03:30 EDT.
    expect(iso).toBe('2026-03-08T07:30:00.000Z');
  });
  it('ambiguous fall-back time takes the first (earlier) occurrence', () => {
    // DST ends 2026-11-01: 01:30 happens twice (05:30Z EDT and 06:30Z EST).
    expect(localDateTimeToUtcIso('America/Toronto', '2026-11-01', '01:30')).toBe('2026-11-01T05:30:00.000Z');
  });
  it('half-hour zone: 9:00 AM St. John\'s (UTC-3:30) → 12:30 UTC', () => {
    expect(localDateTimeToUtcIso('America/St_Johns', '2026-01-15', '09:00')).toBe('2026-01-15T12:30:00.000Z');
  });
  it('UTC passes through unchanged', () => {
    expect(localDateTimeToUtcIso('UTC', '2026-01-15', '09:00')).toBe('2026-01-15T09:00:00.000Z');
  });
  it('rejects bad zones and malformed inputs', () => {
    expect(isValidTimeZone('Not/AZone')).toBe(false);
    expect(() => localDateTimeToUtcIso('Not/AZone', '2026-01-15', '09:00')).toThrow(RangeError);
    expect(() => localDateTimeToUtcIso('UTC', '2026-13-01', '09:00')).toThrow(RangeError);
    expect(() => localDateTimeToUtcIso('UTC', 'tomorrow', '09:00')).toThrow(RangeError);
    expect(() => zonedWallTimeToUtcIso('UTC', 2026, 1, 15, 25)).toThrow(RangeError);
  });
});
