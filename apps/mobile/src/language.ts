import { getItem, setItemAsync } from 'expo-secure-store';
import { reloadAppAsync } from 'expo';
import { currentLanguage, parseLanguage, useLanguageProvider } from '@kaba/shared/native';

const key = 'kaba.language';
const selected = parseLanguage(getItem(key) ?? Intl.DateTimeFormat().resolvedOptions().locale);
useLanguageProvider(() => selected);

export async function switchLanguage() {
  await setItemAsync(key, currentLanguage() === 'en' ? 'de' : 'en');
  await reloadAppAsync();
}

export function localizedFetch(url: string, init?: RequestInit) {
  const headers = new Headers(init?.headers);
  headers.set('Accept-Language', currentLanguage());
  return fetch(url, { ...init, headers });
}
