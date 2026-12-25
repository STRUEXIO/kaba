import { afterEach, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({
  getItem: vi.fn(),
  setItemAsync: vi.fn(),
  reloadAppAsync: vi.fn(),
}));
vi.mock('expo-secure-store', () => native);
vi.mock('expo', () => native);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.resetModules();
});

it('uses English on first launch, sends the locale and preserves request headers', async () => {
  native.getItem.mockReturnValue(null);
  const options = Intl.DateTimeFormat().resolvedOptions();
  vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({ ...options, locale: 'en-US' });
  const request = vi.fn().mockResolvedValue({});
  vi.stubGlobal('fetch', request);
  const { localizedFetch, switchLanguage } = await import('../language');
  const { trK, uiRegion } = await import('../locale');
  expect(trK('Adresse des KaBa-Servers')).toBe('KaBa server address');
  expect(uiRegion()).toBe('en-GB');
  await localizedFetch('https://example.org/', { headers: { Accept: 'application/json' } });
  const headers = request.mock.calls[0]![1].headers;
  expect(headers.get('Accept-Language')).toBe('en');
  expect(headers.get('Accept')).toBe('application/json');
  await switchLanguage();
  expect(native.setItemAsync).toHaveBeenCalledWith('kaba.language', 'de');
  expect(native.reloadAppAsync).toHaveBeenCalledOnce();
});

it('respects a stored language after restart and switches back to English', async () => {
  native.getItem.mockReturnValue('de');
  const { switchLanguage } = await import('../language');
  const { trK } = await import('../locale');
  expect(trK('Abbrechen')).toBe('Abbrechen');
  await switchLanguage();
  expect(native.setItemAsync).toHaveBeenCalledWith('kaba.language', 'en');
});
