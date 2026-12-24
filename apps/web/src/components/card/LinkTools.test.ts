import { describe, expect, it } from 'vitest';
import { normalizeHref } from './LinkTools';

describe('U01: Linkadressen', () => {
  it('ergänzt und prüft', () => {
    expect(normalizeHref('example.com/kaba')).toBe('https://example.com/kaba');
    expect(normalizeHref('https://example.org')).toBe('https://example.org');
    expect(normalizeHref('info@example.com')).toBe('mailto:info@example.com');
    expect(normalizeHref('mailto:a@b.de')).toBe('mailto:a@b.de');
    expect(normalizeHref('javascript:alert(1)')).toBeNull();
    expect(normalizeHref('data:text/html,x')).toBeNull();
    expect(normalizeHref('nur text')).toBeNull();
    expect(normalizeHref('   ')).toBeNull();
  });
});
