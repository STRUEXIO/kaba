import { trK } from '../../locale';
const messages: Record<string,string> = {
  'symbol.choose':'Symbol', 'symbol.search':trK("Symbole suchen …"), 'symbol.none':trK("Ohne Symbol"),
  'symbol.catalogHint':trK("{count} Lucide-Symbole · Suche nach Originalnamen oder deutschen Begriffen."),
  'symbol.selected':trK("Ausgewählt: {name}"), 'symbol.results':trK("{count} Symbole gefunden"),
  'symbol.empty':trK("Keine Symbole gefunden. Versuche einen anderen Begriff oder den Lucide-Namen."),
  'symbol.previous':trK("Zurück"), 'symbol.next':trK("Weiter"), 'symbol.page':trK("Seite {page} von {pages}"),
};
export const symbolText = (key:string, vars?:Record<string,string|number>) => (messages[key]??key).replace(/\{(\w+)\}/g,(_,name:string)=>String(vars?.[name]??`{${name}}`));
