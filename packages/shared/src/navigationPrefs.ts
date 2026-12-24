/** Persönliche Sichtbarkeit zusätzlicher Bereiche, unabhängig von Rechten und Daten. */
export interface NavigationPrefs {
  showOverview: boolean;
  showPlanning: boolean;
}

export function navigationPrefsOf(value?: Partial<NavigationPrefs> | null): NavigationPrefs {
  return { showOverview: value?.showOverview !== false, showPlanning: value?.showPlanning !== false };
}
