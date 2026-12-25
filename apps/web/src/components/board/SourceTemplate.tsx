import { trK } from '../../locale';
import { BUILTIN_TEMPLATES } from '@kaba/shared';

/** 0.67: Herkunft des Boards (Vorlage und Fassung zum Zeitpunkt der Anlage – spätere Fassungen ändern das Board nicht) */
function sourceTemplateText(src: { id: string; version: number }): string {
  const t = BUILTIN_TEMPLATES.find((x) => x.id === src.id);
  if (!t) return trK("Aus einer eigenen Vorlage angelegt");
  return trK("Aus der Vorlage „{0}“ (Fassung {1}{2})", t.name, src.version, (t.version ?? 1) > src.version ? trK(", inzwischen gibt es eine neuere") : '');
}

/** Eigene Datei: Der Vorlagenkatalog soll nicht mit jedem Board geladen werden (0.106) */
export default function SourceTemplate({ src }: { src: { id: string; version: number } }) {
  return <>{sourceTemplateText(src)}</>;
}
