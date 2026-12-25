/*
 * Schlanker Einstieg für die KaBa-App (React Native): nur Typen und Regeln, die die App braucht.
 * Keine Abhängigkeit von zod, DOM oder Browser-APIs. Bei Bedarf hier ergänzen – nicht client.ts bündeln.
 */
export * from './types.js';
export * from './position.js';
export * from './dates.js';
export * from './branding.js';
export * from './mobile.js';

export * from './planning.js';

export { parseLanguage, currentLanguage, useLanguageProvider, uiRegion, translateMessage, builtinInLanguage, type KabaLanguage } from './locale.js';
