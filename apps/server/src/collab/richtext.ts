/*
 * Schema der Beschreibung für den Server (0.48): muss zu `extensions()` in
 * apps/web/src/components/card/RichText.tsx passen (gleiche Knoten und Marken).
 * Daraus wird beim gemeinsamen Bearbeiten das gespeicherte HTML erzeugt.
 */
import { getSchema, type Extensions } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { renderToHTMLString } from '@tiptap/static-renderer/pm/html-string';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import type * as Y from 'yjs';

export const richTextExtensions: Extensions = [
  StarterKit.configure({
    heading: { levels: [2, 3] },
    undoRedo: false,
    link: { autolink: true, defaultProtocol: 'https', HTMLAttributes: { rel: 'noopener noreferrer nofollow', target: '_blank' } },
  }),
  TaskList,
  TaskItem.configure({ nested: true }),
];
export const richTextSchema = getSchema(richTextExtensions);

/** Feld im Y.Doc (Standard der Tiptap-Erweiterung „Collaboration“) */
export const FRAGMENT = 'default';

const isEmpty = (html: string) => !html.replace(/<[^>]*>/g, '').trim();

/** Y.Doc → gespeichertes HTML (null = leer) */
export function docToHtml(doc: Y.Doc): string | null {
  const node = yXmlFragmentToProseMirrorRootNode(doc.getXmlFragment(FRAGMENT), richTextSchema);
  const html = renderToHTMLString({ extensions: richTextExtensions, content: node.toJSON() });
  return isEmpty(html) ? null : html;
}
