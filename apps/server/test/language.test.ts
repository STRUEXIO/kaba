import { expect, it } from 'vitest';
import { languageFor, requestLanguage } from '../src/language.js';
import { trK } from '../src/locale.js';

it('prefers the explicit language over browser defaults', () => {
  expect(languageFor(new Headers({'accept-language':'en-US'}))).toBe('en');
  expect(languageFor(new Headers({'accept-language':'en-US', cookie:'x=1; kaba_lang=de'}))).toBe('de');
  expect(languageFor(new Headers())).toBe('de');
});

it('isolates concurrent requests and preserves user input', async () => {
  const values = await Promise.all((['en', 'de'] as const).map(lang => requestLanguage.run(lang, async () => {
    await Promise.resolve();
    return trK('{0} hat „{1}“ kommentiert', '$&', 'Karte {0}');
  })));
  expect(values).toEqual(['$& commented on “Karte {0}”', '$& hat „Karte {0}“ kommentiert']);
});

it('renders report chrome in English without translating user data', async () => {
  const { page, headerFooter } = await import('../src/reports/html.js');
  requestLanguage.run('en', () => {
    const html = page({ title: 'Karte', body: '<p>Beschreibung</p>', accent: '#123456', landscape: false });
    expect(html).toContain('lang="en"');
    expect(html).toContain('<p>Beschreibung</p>');
    expect(headerFooter('', '').footerTemplate).toContain('Created with KaBa');
  });
});

it('resolves named references in English form templates without changing question IDs', async () => {
  const { builtinInLanguage, FORM_TEMPLATES } = await import('@kaba/shared');
  requestLanguage.run('en', () => {
    for (const tpl of builtinInLanguage(FORM_TEMPLATES)) {
      const names = new Set([...tpl.needs.labels.map(l => 'label:' + l.name), ...tpl.needs.fields.map(f => 'field:' + f.name)]);
      for (const ref of JSON.stringify(tpl.definition).matchAll(/"((?:label|field):[^"]+)"/g)) {
        expect(names.has(ref[1]!), tpl.key + ' ' + ref[1]).toBe(true);
      }
    }
    expect(JSON.stringify(builtinInLanguage(FORM_TEMPLATES))).toContain('{{q:veranstaltung}}');
  });
});

it('preserves identifiers and question bindings across the built-in catalogs', async () => {
  const { builtinInLanguage, FORM_TEMPLATES, BUILTIN_TEMPLATES } = await import('@kaba/shared');
  const links = (catalog: unknown) => JSON.stringify(catalog).match(/"(?:id|key|q|type|mode|kind|op)":"[^"]+"|\{\{q:[^}]+\}\}/g);
  requestLanguage.run('en', () => {
    for (const catalog of [FORM_TEMPLATES, BUILTIN_TEMPLATES]) {
      const localized = builtinInLanguage(catalog);
      expect(links(localized)).toEqual(links(catalog));
      expect(localized.map(t => t.name)).not.toEqual(catalog.map(t => t.name));
    }
    expect(JSON.stringify(builtinInLanguage(FORM_TEMPLATES))).toContain('"stufe":"mittel"');
  });
});
