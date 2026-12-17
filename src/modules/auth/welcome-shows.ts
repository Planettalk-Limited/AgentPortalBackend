// The partner portal's welcome pop-up ("Welcome to the PlanetTalk Partner Network!").
//
// It used to key off `isFirstLogin`, which password logins never cleared, so most partners
// saw it on every login. Now it shows on a partner's first WELCOME_MAX_SHOWS logins and
// never again, counted in `metadata.welcomeShownCount`.

export const WELCOME_MAX_SHOWS = 2;

type WelcomeUser = {
  isFirstLogin?: boolean | null;
  lastLoginAt?: Date | string | null;
  metadata?: Record<string, any> | null;
};

/** How many times this partner has already been shown the welcome. */
export function welcomeShownCount(user: WelcomeUser): number {
  const stored = Number(user.metadata?.welcomeShownCount);
  if (Number.isFinite(stored) && stored >= 0) return stored;
  // No count yet. A partner who has logged in before this was counted has already seen
  // it (often many times), so they're done; a brand-new partner starts at zero.
  return user.lastLoginAt ? WELCOME_MAX_SHOWS : 0;
}

/** Whether this login should show the welcome. Call before lastLoginAt is updated. */
export function shouldShowWelcome(user: WelcomeUser): boolean {
  const shown = welcomeShownCount(user);
  if (shown >= WELCOME_MAX_SHOWS) return false;
  // First show needs a new partner; the second follows the first.
  return shown > 0 || user.isFirstLogin === true;
}
