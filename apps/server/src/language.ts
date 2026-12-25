import { AsyncLocalStorage } from 'node:async_hooks';
import { parseLanguage, useLanguageProvider, type KabaLanguage } from '@kaba/shared';

export const requestLanguage = new AsyncLocalStorage<KabaLanguage>();
useLanguageProvider(() => requestLanguage.getStore() ?? 'de');

export function languageFor(headers: Headers): KabaLanguage {
  const choice = headers.get('cookie')?.match(/(?:^|;\s*)kaba_lang=(en|de)(?:;|$)/)?.[1];
  return parseLanguage(choice ?? headers.get('accept-language')?.split(/[,;]/)[0]);
}
