import { describe, expect, it } from 'vitest';
import { cardTitleFromFile } from './fileCards.js';

describe('Kartentitel aus dem Dateinamen (0.105)', () => {
  it.each([
    ['Angebot Zeltverleih.pdf', 'Angebot Zeltverleih'],
    ['Plakat_A3.final.PSD', 'Plakat_A3.final'],
    ['Archiv.7z', 'Archiv'],
    ['Protokoll 12.3', 'Protokoll 12.3'],
    ['LIESMICH', 'LIESMICH'],
    ['.env', '.env'],
    ['  ', 'Datei'],
    ['U\u0308bersicht.xlsx', 'Übersicht'],
  ])('%s → %s', (name, title) => expect(cardTitleFromFile(name)).toBe(title));
  it('höchstens so lang wie ein Kartentitel', () => expect(cardTitleFromFile(`${'x'.repeat(600)}.pdf`)).toHaveLength(500));
});
