import { english } from './english.js';

export type KabaLanguage = 'de' | 'en';

export function parseLanguage(value?: string | null): KabaLanguage {
  return /^en(?:-|$)/i.test(value?.trim() ?? '') ? 'en' : 'de';
}

// The server installs a request-local provider. Never store a user's choice in process state.
let resolveLanguage: () => KabaLanguage = () =>
  parseLanguage((globalThis as { document?: { documentElement: { lang: string } } }).document?.documentElement.lang);
export function useLanguageProvider(provider: () => KabaLanguage) {
  resolveLanguage = provider;
}
export function currentLanguage() { return resolveLanguage(); }
export function uiRegion() { return currentLanguage() === 'en' ? 'en-GB' : 'de-DE'; }

export function translateMessage(messages: Readonly<Record<string, string>>, text: string, args: unknown[]) {
  const pattern = currentLanguage() === 'en' && Object.hasOwn(messages, text) ? messages[text]! : text;
  return args.length ? pattern.replace(/\{(\d+)\}/g, (token, n) => Number(n) < args.length ? String(args[Number(n)]) : token) : pattern;
}

export function trK(text: string, ...args: unknown[]) {
  return translateMessage(english, text, args);
}

// Only use with entirely built-in catalog entries, never with saved boards or user content.
export function builtinInLanguage<T>(value: T): T {
  if (currentLanguage() === 'de') return value;
  // Option IDs are also used as route operands and fixture answers. A German ID
  // such as "mittel" must survive even if it is also a translatable label.
  const ids = new Set<string>();
  function collect(node: unknown) {
    if (!node || typeof node !== 'object') return;
    if ('id' in node && typeof node.id === 'string') ids.add(node.id);
    for (const child of Object.values(node)) collect(child);
  }
  collect(value);
  function localize(node: unknown, key = ''): unknown {
    if (typeof node === 'string') {
      if (['id', 'key', 'q', 'type', 'mode', 'kind', 'op'].includes(key) || ids.has(node)) return node;
      const ref = /^(field|label):(.+)$/.exec(node);
      if (ref && !/^\d+$/.test(ref[2]!)) return `${ref[1]}:${trK(ref[2]!)}`;
      return node.replace(/^(\s*)(.*?)(\s*)$/s, (_, start, text, end) => start + trK(text) + end);
    }
    if (Array.isArray(node)) return node.map(child => localize(child, key));
    if (node && typeof node === 'object')
      return Object.fromEntries(Object.entries(node).map(([k, child]) => [k, localize(child, k)]));
    return node;
  }
  return localize(value) as T;
}
