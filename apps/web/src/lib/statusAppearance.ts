import type { ViewConfig } from '@kaba/shared';

/** Nur Darstellung merken: Suchbegriffe, Personenfilter und gespeicherte Ansichten bleiben unberührt. */
export function statusAppearance(value: unknown): Pick<ViewConfig, 'boardStatus' | 'listStatus' | 'columnColorMode'> {
  const v = value && typeof value === 'object' ? value as ViewConfig : {} as ViewConfig;
  return {
    boardStatus: ['icon', 'title', 'both'].includes(v.boardStatus ?? '') ? v.boardStatus : 'title',
    listStatus: ['none', 'icon', 'title', 'both'].includes(v.listStatus ?? '') ? v.listStatus : 'none',
    columnColorMode: ['column', 'icon', 'title', 'both'].includes(v.columnColorMode ?? '') ? v.columnColorMode : 'column',
  };
}
export function appearanceParams(query: URLSearchParams, remembered: unknown): URLSearchParams {
  const p = new URLSearchParams(query), a = statusAppearance(remembered);
  if (!p.has('bstatus')) p.set('bstatus', a.boardStatus!);
  if (!p.has('lstatus')) p.set('lstatus', a.listStatus!);
  if (!p.has('colcolor')) p.set('colcolor', a.columnColorMode!);
  return p;
}
