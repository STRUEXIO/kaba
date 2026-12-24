import { BUILTIN_TEMPLATES } from '@kaba/shared';

/** 0.67: Herkunft des Boards (Vorlage und Fassung zum Zeitpunkt der Anlage – spätere Fassungen ändern das Board nicht) */
function sourceTemplateText(src: { id: string; version: number }): string {
  const t = BUILTIN_TEMPLATES.find((x) => x.id === src.id);
  if (!t) return 'Aus einer eigenen Vorlage angelegt';
  return `Aus der Vorlage „${t.name}“ (Fassung ${src.version}${(t.version ?? 1) > src.version ? ', inzwischen gibt es eine neuere' : ''})`;
}

/** Eigene Datei: Der Vorlagenkatalog soll nicht mit jedem Board geladen werden (0.106) */
export default function SourceTemplate({ src }: { src: { id: string; version: number } }) {
  return <>{sourceTemplateText(src)}</>;
}
