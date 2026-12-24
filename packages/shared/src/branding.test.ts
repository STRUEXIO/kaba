import { describe, expect, it } from 'vitest';
import { accentReport, BRAND_PALETTE, contrast, DEFAULT_TOKENS, deriveAccent, EMPTY_BRANDING, normalizeHex, resolveBrandChain, THEME_INK, THEME_SURFACES, type BrandingValues } from './branding';

const check = (t: ReturnType<typeof deriveAccent>, mode: 'light' | 'dark') => {
  const { surface, panel } = THEME_SURFACES[mode];
  expect(contrast(t.accent, panel), `accent/panel ${mode}`).toBeGreaterThanOrEqual(3);
  expect(contrast(t.accent, surface), `accent/surface ${mode}`).toBeGreaterThanOrEqual(3);
  expect(contrast(t.onAccent, t.accent), `on/accent ${mode}`).toBeGreaterThanOrEqual(4.5);
  expect(contrast(t.text, panel), `text/panel ${mode}`).toBeGreaterThanOrEqual(4.5);
  expect(contrast(t.text, surface), `text/surface ${mode}`).toBeGreaterThanOrEqual(4.5);
  expect(contrast(t.text, t.soft), `text/soft ${mode}`).toBeGreaterThanOrEqual(4.5);
  expect(contrast(THEME_INK[mode].ink, t.soft), `ink/soft ${mode}`).toBeGreaterThanOrEqual(4.5);
  expect(contrast(THEME_INK[mode].inkSoft, t.tint), `inkSoft/tint ${mode}`).toBeGreaterThanOrEqual(4.5);
};

describe('Branding: Farbableitung (V06, A01 Kontrast)', () => {
  const extremes = ['#ffffff', '#000000', '#ffff00', '#fcc419', '#00ff00', '#00ffff', '#ff00ff', '#7f7f7f', '#1d2128', '#f6f7f9', '#e03131', '#0b7285', ...BRAND_PALETTE.map((p) => p.hex)];
  for (const hex of extremes)
    for (const mode of ['light', 'dark'] as const)
      it(`${hex} ${mode}`, () => check(deriveAccent(hex, mode), mode));

  it('Gelb bekommt dunkle Schrift, Blau bleibt im Hellen unverändert', () => {
    expect(deriveAccent('#fcc419', 'light').onAccent).not.toBe('#ffffff');
    expect(deriveAccent('#3b5bdb', 'light').accent).toBe('#3b5bdb');
    expect(accentReport('#fcc419').some((r) => r.darkText)).toBe(true);
  });

  it('Standardwerte erfüllen die Kontrastgrenzen für Schrift', () => {
    for (const mode of ['light', 'dark'] as const) {
      const t = DEFAULT_TOKENS[mode];
      expect(contrast(t.text, THEME_SURFACES[mode].panel)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(t.text, t.soft)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(t.onAccent, t.accent)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(THEME_INK[mode].inkSoft, t.tint)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('HEX normalisieren', () => {
    expect(normalizeHex('ABC')).toBe('#aabbcc');
    expect(normalizeHex('#12345g')).toBeNull();
  });
});

describe('Branding: Vererbung (B01, B02)', () => {
  const v = (p: Partial<BrandingValues>): BrandingValues => ({ ...EMPTY_BRANDING, ...p });
  it('Board ersetzt nur das Logo und behält die Teamfarbe', () => {
    const r = resolveBrandChain([
      { scope: 'instance', values: v({ logo: { mode: 'custom', main: 'i' }, accent: { mode: 'custom', hex: '#3b5bdb' } }) },
      { scope: 'team', values: v({ accent: { mode: 'custom', hex: '#0b7285' } }) },
      { scope: 'board', values: v({ logo: { mode: 'custom', main: 'b', mark: 'bm' } }) },
    ]);
    expect(r.logo).toEqual({ set: { mode: 'custom', main: 'b', mark: 'bm' }, origin: 'board' });
    expect(r.accent).toEqual({ hex: '#0b7285', origin: 'team' });
    expect(r.header.origin).toBe('default');
  });
  it('„Kein Logo“ wird nicht durch ein übergeordnetes ersetzt; Sets werden nicht gemischt', () => {
    const r = resolveBrandChain([
      { scope: 'instance', values: v({ logo: { mode: 'custom', main: 'i', dark: 'id', mark: 'im' } }) },
      { scope: 'board', values: v({ logo: { mode: 'none' } }) },
    ]);
    expect(r.logo).toEqual({ set: null, origin: 'board' });
    const r2 = resolveBrandChain([
      { scope: 'instance', values: v({ logo: { mode: 'custom', main: 'i', dark: 'id' } }) },
      { scope: 'board', values: v({ logo: { mode: 'custom', main: 'b' } }) },
    ]);
    expect(r2.logo.set).toEqual({ mode: 'custom', main: 'b' });
  });
});
