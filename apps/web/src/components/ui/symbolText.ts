const messages: Record<string,string> = {
  'symbol.choose':'Symbol', 'symbol.search':'Symbole suchen …', 'symbol.none':'Ohne Symbol',
  'symbol.catalogHint':'{count} Lucide-Symbole · Suche nach Originalnamen oder deutschen Begriffen.',
  'symbol.selected':'Ausgewählt: {name}', 'symbol.results':'{count} Symbole gefunden',
  'symbol.empty':'Keine Symbole gefunden. Versuche einen anderen Begriff oder den Lucide-Namen.',
  'symbol.previous':'Zurück', 'symbol.next':'Weiter', 'symbol.page':'Seite {page} von {pages}',
};
export const symbolText = (key:string, vars?:Record<string,string|number>) => (messages[key]??key).replace(/\{(\w+)\}/g,(_,name:string)=>String(vars?.[name]??`{${name}}`));
