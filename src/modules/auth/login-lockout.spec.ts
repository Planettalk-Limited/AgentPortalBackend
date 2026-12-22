import { afterFailure, cleared, hasFailures, lockedUntil, lockMinutes } from './login-lockout';

describe('login lockout', () => {
  const now = new Date('2026-12-22T12:00:00.000Z');
  const fail = (meta: any, times: number, at = now) => {
    let m = meta;
    for (let i = 0; i < times; i++) m = afterFailure(m, at);
    return m;
  };

  it('does not lock before the fifth wrong password', () => {
    const m = fail({ foo: 1 }, 4);
    expect(lockedUntil(m, now)).toBeNull();
    expect(m.foo).toBe(1);
    expect(m.security.failedLogins).toBe(4);
  });

  it('locks for 15 minutes at the fifth', () => {
    const m = fail({}, 5);
    expect(lockedUntil(m, now)?.toISOString()).toBe('2026-12-22T12:15:00.000Z');
    expect(lockedUntil(m, new Date('2026-12-22T12:16:00.000Z'))).toBeNull();
  });

  it('locks longer as wrong passwords continue', () => {
    expect(lockMinutes(10)).toBe(60);
    expect(lockMinutes(15)).toBe(1440);
    expect(lockMinutes(40)).toBe(1440);
    const m = fail({}, 10);
    expect(lockedUntil(m, now)?.toISOString()).toBe('2026-12-22T13:00:00.000Z');
  });

  it('does not extend a lock on every guess between thresholds', () => {
    const locked = fail({}, 5);
    const later = afterFailure(locked, new Date('2026-12-22T12:05:00.000Z'));
    expect(later.security.lockedUntil).toBe(locked.security.lockedUntil);
  });

  it('clears the count and lock but keeps other metadata', () => {
    const m = cleared(fail({ keep: 'x' }, 7));
    expect(hasFailures(m)).toBe(false);
    expect(m).toEqual({ keep: 'x' });
    expect(cleared(null)).toEqual({});
  });
});
