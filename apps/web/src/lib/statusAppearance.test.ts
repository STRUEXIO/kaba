import { describe, expect, it } from 'vitest';
import { configFromParams } from '@kaba/shared';
import { appearanceParams, statusAppearance } from './statusAppearance';
describe('Gemerkte Statusdarstellung', () => {
  it('stellt nach Rückkehr ohne URL-Parameter Symbol, Titel und Farbmodus wieder her', () => {
    const saved = statusAppearance({ boardStatus: 'both', listStatus: 'icon', columnColorMode: 'both', filter: { q: 'vertraulich' } });
    expect(configFromParams(appearanceParams(new URLSearchParams(), saved))).toMatchObject({ boardStatus: 'both', listStatus: 'icon', columnColorMode: 'both', filter: {} });
  });
  it('beachtet geteilte Adressen einschließlich expliziter Standardwerte', () => {
    const q = new URLSearchParams('bstatus=title&lstatus=none&colcolor=column&q=Plan');
    const c = configFromParams(appearanceParams(q, { boardStatus: 'both', listStatus: 'both', columnColorMode: 'icon' }));
    expect(c.boardStatus ?? 'title').toBe('title'); expect(c.listStatus ?? 'none').toBe('none'); expect(c.columnColorMode ?? 'column').toBe('column'); expect(c.filter.q).toBe('Plan');
    expect(q.toString()).toBe('bstatus=title&lstatus=none&colcolor=column&q=Plan');
  });
  it('setzt beschädigte gespeicherte Werte auf die schlichte Anzeige zurück', () => {
    expect(statusAppearance({ boardStatus: 'invalid', listStatus: 123 })).toEqual({ boardStatus: 'title', listStatus: 'none', columnColorMode: 'column' });
  });
});
