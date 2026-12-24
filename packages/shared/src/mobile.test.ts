import { describe, expect, it } from 'vitest';
import { checkMobileConfig, normalizeInstanceUrl, pkceChallenge } from './mobile';

describe('normalizeInstanceUrl', () => {
  it('ergänzt https und normalisiert Host', () => {
    expect(normalizeInstanceUrl('  Kanban.Firma.de/ ')).toEqual({ ok: true, url: 'https://kanban.firma.de', host: 'kanban.firma.de' });
    expect(normalizeInstanceUrl('https://kaba.example.org:8443')).toEqual({ ok: true, url: 'https://kaba.example.org:8443', host: 'kaba.example.org:8443' });
    expect(normalizeInstanceUrl('https://bücher.example')).toMatchObject({ ok: true, url: 'https://xn--bcher-kva.example' });
  });
  it('lehnt Zugangsdaten, Abfragen, Unterpfade und http ab', () => {
    expect(normalizeInstanceUrl('')).toEqual({ ok: false, reason: 'empty' });
    expect(normalizeInstanceUrl('https://max:geheim@kaba.de')).toEqual({ ok: false, reason: 'credentials' });
    expect(normalizeInstanceUrl('kaba.de?x=1')).toEqual({ ok: false, reason: 'query' });
    expect(normalizeInstanceUrl('kaba.de/#a')).toEqual({ ok: false, reason: 'query' });
    expect(normalizeInstanceUrl('kaba.de/kaba/')).toEqual({ ok: false, reason: 'subpath' });
    expect(normalizeInstanceUrl('http://kaba.de')).toEqual({ ok: false, reason: 'http' });
    expect(normalizeInstanceUrl('ftp://kaba.de')).toEqual({ ok: false, reason: 'invalid' });
    expect(normalizeInstanceUrl('kaba de')).toEqual({ ok: false, reason: 'invalid' });
  });
  it('http nur für localhost und nur auf Wunsch', () => {
    expect(normalizeInstanceUrl('http://localhost:3000')).toEqual({ ok: false, reason: 'http' });
    expect(normalizeInstanceUrl('http://localhost:3000', { allowHttpLocal: true })).toMatchObject({ ok: true, url: 'http://localhost:3000' });
  });
});

describe('checkMobileConfig', () => {
  const base = { product: 'kaba', instanceId: 'x', apiVersion: 1, minApiVersion: 1 };
  it('erkennt fremde Server und Versionen', () => {
    expect(checkMobileConfig({ ok: true })).toEqual({ ok: false, reason: 'not-kaba' });
    expect(checkMobileConfig('<html>')).toEqual({ ok: false, reason: 'not-kaba' });
    expect(checkMobileConfig(base).ok).toBe(true);
    expect(checkMobileConfig({ ...base, apiVersion: 1 }, 2)).toEqual({ ok: false, reason: 'server-too-old' });
    expect(checkMobileConfig({ ...base, apiVersion: 3, minApiVersion: 2 }, 1)).toEqual({ ok: false, reason: 'app-too-old' });
    expect(checkMobileConfig({ ...base, apiVersion: 3, minApiVersion: 1, neu: true }, 1).ok).toBe(true);
  });
});

describe('pkceChallenge', () => {
  it('S256 als base64url ohne Auffüllung', async () => {
    const { createHash } = await import('node:crypto');
    const v = 'dBjftJeZ4CVP-mB92K79Y4Sk8hG6s4iVyM9ap6zgrgk';
    expect(await pkceChallenge(v)).toBe(createHash('sha256').update(v).digest('base64url'));
  });
});
