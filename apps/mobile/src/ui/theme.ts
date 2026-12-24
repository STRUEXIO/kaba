import { DEFAULT_ACCENT, deriveAccent, THEME_INK, THEME_SURFACES } from '@kaba/shared/native';
import { useMemo } from 'react';
import { Platform, useColorScheme } from 'react-native';

export interface Theme {
  dark: boolean;
  bg: string;
  panel: string;
  ink: string;
  inkSoft: string;
  line: string;
  accent: string;
  onAccent: string;
  accentText: string;
  accentSoft: string;
  danger: string;
}

/** Farben wie im Web (gleiche Ableitung der Markenfarbe), Flächen nach Plattform */
export function useTheme(brand?: string | null): Theme {
  const scheme = useColorScheme();
  return useMemo(() => {
    const mode = scheme === 'dark' ? 'dark' : 'light';
    const a = deriveAccent(brand ?? DEFAULT_ACCENT, mode);
    const ios = Platform.OS === 'ios';
    return {
      dark: mode === 'dark',
      // iOS: gruppierte Systemflächen; Android: Material-Flächen
      bg: mode === 'dark' ? (ios ? '#000000' : THEME_SURFACES.dark.surface) : ios ? '#f2f2f7' : THEME_SURFACES.light.surface,
      panel: mode === 'dark' ? (ios ? '#1c1c1e' : THEME_SURFACES.dark.panel) : '#ffffff',
      ink: THEME_INK[mode].ink,
      inkSoft: THEME_INK[mode].inkSoft,
      line: mode === 'dark' ? '#38383a' : '#d8dbe0',
      accent: a.accent,
      onAccent: a.onAccent,
      accentText: a.text,
      accentSoft: a.soft,
      danger: mode === 'dark' ? '#ff6b6b' : '#c92a2a',
    };
  }, [scheme, brand]);
}

/** Labelfarben (wie im Web, gut lesbar auf hell und dunkel) */
export const LABEL_HEX: Record<string, string> = {
  green: '#2f9e44',
  yellow: '#f0b400',
  orange: '#f76707',
  red: '#e03131',
  purple: '#9c36b5',
  blue: '#1c7ed6',
  sky: '#1098ad',
  lime: '#74b816',
  pink: '#d6336c',
  gray: '#868e96',
};
