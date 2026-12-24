import { describe, expect, it } from 'vitest';
import { DASHBOARD_TEMPLATES, dashboardFromTemplate, DEFAULT_DASH_FILTER, effectiveFilter, safeLink, widgetFilterChips, type DashboardTemplate } from './dashboard.js';
import { dashboardConfigSchema } from './schemas.js';

let n = 0;
const id = () => `widget${++n}`;

describe('Übersichten', () => {
  it('jede Vorlage ist eine gültige Konfiguration ohne Kartendaten', () => {
    for (const k of Object.keys(DASHBOARD_TEMPLATES) as DashboardTemplate[]) {
      const d = dashboardFromTemplate(k, id);
      expect(dashboardConfigSchema.safeParse(d).success, k).toBe(true);
      // Kartendaten wären IDs oder Listen – die Einstellung „cards: open/all“ ist keine
      expect(JSON.stringify(d)).not.toMatch(/cardId|"cards":\[/);
    }
    expect(dashboardFromTemplate('arbeitstag', id).widgets[0]!.type).toBe('deadlines');
  });

  it('abweichende Filter überschreiben nur ihre Schlüssel und sind als Chip markiert', () => {
    const dash = { ...DEFAULT_DASH_FILTER, assignees: ['me'] };
    const w = { type: 'tasks' as const, filter: { assignees: ['none'] } };
    expect(effectiveFilter(dash, w)).toMatchObject({ assignees: ['none'], days: 30 });
    expect(widgetFilterChips(dash, w)).toEqual([{ label: 'Ohne Zuständige', own: true }]);
    expect(widgetFilterChips(dash, { type: 'flow', filter: {} })).toEqual([{ label: 'Mir zugewiesen', own: false }, { label: 'Letzte 30 Tage', own: false }]);
    expect(widgetFilterChips(dash, { type: 'links', filter: {} })).toEqual([]);
  });

  it('Verknüpfungen nur intern oder https', () => {
    expect(safeLink('/b/123')).toEqual({ href: '/b/123', external: false });
    expect(safeLink('https://example.org/a?b=1')).toEqual({ href: 'https://example.org/a?b=1', external: true });
    for (const bad of ['javascript:alert(1)', 'http://example.org', '//evil.example', 'data:text/html,x', ' ']) expect(safeLink(bad), bad).toBeNull();
  });
});
