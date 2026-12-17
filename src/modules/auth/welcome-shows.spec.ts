import { shouldShowWelcome, welcomeShownCount, WELCOME_MAX_SHOWS } from './welcome-shows';

describe('welcome pop-up shows', () => {
  it('shows on a new partner\'s first and second login, then never', () => {
    expect(WELCOME_MAX_SHOWS).toBe(2);
    expect(shouldShowWelcome({ isFirstLogin: true, lastLoginAt: null, metadata: {} })).toBe(true);
    expect(shouldShowWelcome({ isFirstLogin: true, lastLoginAt: new Date(), metadata: { welcomeShownCount: 1 } })).toBe(true);
    expect(shouldShowWelcome({ isFirstLogin: true, lastLoginAt: new Date(), metadata: { welcomeShownCount: 2 } })).toBe(false);
  });

  it('gives the second show even after the first-login flag was cleared (2FA / OTP logins)', () => {
    expect(shouldShowWelcome({ isFirstLogin: false, lastLoginAt: new Date(), metadata: { welcomeShownCount: 1 } })).toBe(true);
  });

  it('never shows to a partner who was not new and has no count', () => {
    expect(shouldShowWelcome({ isFirstLogin: false, lastLoginAt: null, metadata: null })).toBe(false);
  });

  it('treats partners who logged in before counting began as done', () => {
    const legacy = { isFirstLogin: true, lastLoginAt: new Date('2026-11-01'), metadata: {} };
    expect(welcomeShownCount(legacy)).toBe(WELCOME_MAX_SHOWS);
    expect(shouldShowWelcome(legacy)).toBe(false);
  });

  it('stays shut after an admin password reset sets the first-login flag again', () => {
    expect(shouldShowWelcome({ isFirstLogin: true, lastLoginAt: new Date(), metadata: { welcomeShownCount: 2 } })).toBe(false);
  });
});
