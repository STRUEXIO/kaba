import { trK } from '../../locale';
import { useEffect, useRef } from 'react';
import { EditorContent, generateJSON, getHTMLFromFragment, getSchema, useEditor, useEditorState, type Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { Placeholder } from '@tiptap/extensions';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import Collaboration from '@tiptap/extension-collaboration';
import CollaborationCaret from '@tiptap/extension-collaboration-caret';
import { prosemirrorJSONToYXmlFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import type * as Y from 'yjs';
import type { CollabSession } from '../../lib/collab';
import { Bold, Heading2, Italic, Link2, List, ListChecks, ListOrdered, SquareCode, Strikethrough } from 'lucide-react';
import { cx } from '../ui/ui';
import { CodeBlockTools, toggleCodeBlock } from './CodeBlock';
import { LinkBar, useLinkDialog } from './LinkTools';

/** Ältere Beschreibungen sind reiner Text – in Absätze umwandeln */
export function toHtml(value: string | null): string {
  if (!value) return '';
  if (/^\s*</.test(value)) return value;
  return value
    .split(/\n{2,}/)
    .map((p) => `<p>${p.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n/g, '<br>')}</p>`)
    .join('');
}

export function isEmptyHtml(html: string | null | undefined) {
  return !html || !html.replace(/<[^>]*>/g, '').trim();
}

/** Gleiche Knoten und Marken wie apps/server/src/collab/richtext.ts (Server erzeugt daraus das HTML) */
const extensions = (editable: boolean, collab = false) => [
  StarterKit.configure({
    heading: { levels: [2, 3] },
    // Beim gemeinsamen Bearbeiten macht Yjs „Rückgängig“ (nur eigene Änderungen)
    ...(collab ? { undoRedo: false as const } : {}),
    link: {
      openOnClick: !editable,
      autolink: true,
      defaultProtocol: 'https',
      HTMLAttributes: { rel: 'noopener noreferrer nofollow', target: '_blank' },
    },
  }),
  TaskList,
  TaskItem.configure({ nested: true }),
  CodeBlockTools,
  Placeholder.configure({ placeholder: editable ? trK("Details, Links, Aufgaben … (Markdown-Kürzel gehen)") : trK("Keine Beschreibung") }),
];

/* ---------- Yjs: Umwandlung für das gemeinsame Bearbeiten (0.48) ---------- */

const FRAGMENT = 'default';
let schemaCache: ReturnType<typeof getSchema> | null = null;
const schema = () => (schemaCache ??= getSchema(extensions(true, true)));

/** Gespeichertes HTML als Anfangsinhalt in ein leeres Y.Doc schreiben */
export function seedDoc(doc: Y.Doc, html: string | null) {
  const json = generateJSON(toHtml(html) || '<p></p>', extensions(true, true));
  prosemirrorJSONToYXmlFragment(schema(), json, doc.getXmlFragment(FRAGMENT));
}

/** Inhalt eines Y.Doc als HTML (z. B. um nicht Übernommenes zu zeigen) */
export function docHtml(doc: Y.Doc): string {
  try {
    const node = yXmlFragmentToProseMirrorRootNode(doc.getXmlFragment(FRAGMENT), schema());
    const html = getHTMLFromFragment(node.content, schema());
    return isEmptyHtml(html) ? '' : html;
  } catch {
    return '';
  }
}

/** Beschreibung nur lesen (Links öffnen sich in neuem Tab). Folgt Änderungen anderer sofort. */
export function RichTextView({ value }: { value: string | null }) {
  const editor = useEditor({
    immediatelyRender: true,
    editable: false,
    content: toHtml(value),
    extensions: extensions(false),
    editorProps: { attributes: { class: 'kaba-prose px-1 py-1 outline-none text-base sm:text-sm leading-relaxed', 'aria-label': trK("Beschreibung") } },
  });
  useEffect(() => {
    editor?.commands.setContent(toHtml(value), { emitUpdate: false });
  }, [value, editor]);
  if (!editor) return null;
  return <EditorContent editor={editor} />;
}

/**
 * Beschreibung bearbeiten (Tiptap). Markdown-Kürzel funktionieren beim Tippen
 * (# Überschrift, - Liste, [ ] Aufgabe, **fett**). Gespeichert wird NICHT beim Verlassen,
 * sondern ausdrücklich über „Speichern“ – jede Änderung landet sofort als Entwurf bei `onChange`.
 * Änderungen anderer überschreiben den Text hier nie.
 */
export function RichTextEditor({
  initial,
  onChange,
  onSubmit,
  autoFocus,
}: {
  initial: string;
  onChange: (html: string) => void;
  onSubmit?: () => void;
  autoFocus?: boolean;
}) {
  const cb = useRef({ onChange, onSubmit });
  cb.current = { onChange, onSubmit };
  const editor = useEditor({
    immediatelyRender: true,
    editable: true,
    content: toHtml(initial),
    extensions: extensions(true),
    editorProps: {
      attributes: {
        class: 'kaba-prose min-h-32 px-3 py-2.5 outline-none text-base sm:text-sm leading-relaxed',
        'aria-label': trK("Beschreibung bearbeiten"),
        'aria-multiline': 'true',
      },
      handleKeyDown: (_view, e) => {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          cb.current.onSubmit?.();
          return true;
        }
        return false;
      },
    },
    onUpdate: ({ editor: e }) => cb.current.onChange(e.isEmpty ? '' : e.getHTML()),
  });

  // Fokus erst nach dem Einhängen setzen (die Option `autofocus` greift im Dialog nicht zuverlässig)
  useEffect(() => {
    if (!autoFocus || !editor) return;
    const t = requestAnimationFrame(() => editor.commands.focus('end'));
    return () => cancelAnimationFrame(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor]);

  if (!editor) return null;
  return (
    <div className="rounded-lg border border-[var(--line)] focus-within:border-accent">
      <Toolbar editor={editor} />
      <EditorContent editor={editor} />
    </div>
  );
}

function Toolbar({ editor }: { editor: Editor }) {
  const state = useEditorState({
    editor,
    selector: ({ editor: e }) =>
      e
        ? {
            bold: e.isActive('bold'),
            italic: e.isActive('italic'),
            strike: e.isActive('strike'),
            h2: e.isActive('heading', { level: 2 }),
            bullet: e.isActive('bulletList'),
            ordered: e.isActive('orderedList'),
            task: e.isActive('taskList'),
            codeBlock: e.isActive('codeBlock'),
            link: e.isActive('link'),
          }
        : null,
  });

  const link = useLinkDialog(editor);
  const btn = (active: boolean | undefined, label: string, icon: React.ReactNode, run: () => void) => (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={!!active}
      onMouseDown={(e) => e.preventDefault()}
      onClick={run}
      className={cx(
        'inline-flex size-9 items-center justify-center rounded-md text-[var(--ink-soft)] hover:bg-black/5 dark:hover:bg-white/10',
        active && 'bg-black/10 text-[var(--ink)] dark:bg-white/15',
      )}
    >
      {icon}
    </button>
  );

  return (
    <>
      <div className="flex flex-wrap gap-0.5 border-b border-[var(--line)] p-1" role="toolbar" aria-label={trK("Formatierung")}>
        {btn(state?.bold, trK("Fett"), <Bold size={16} />, () => editor.chain().focus().toggleBold().run())}
        {btn(state?.italic, trK("Kursiv"), <Italic size={16} />, () => editor.chain().focus().toggleItalic().run())}
        {btn(state?.strike, trK("Durchgestrichen"), <Strikethrough size={16} />, () => editor.chain().focus().toggleStrike().run())}
        {btn(state?.h2, trK("Überschrift"), <Heading2 size={16} />, () => editor.chain().focus().toggleHeading({ level: 2 }).run())}
        {btn(state?.bullet, trK("Aufzählung"), <List size={16} />, () => editor.chain().focus().toggleBulletList().run())}
        {btn(state?.ordered, trK("Nummerierte Liste"), <ListOrdered size={16} />, () => editor.chain().focus().toggleOrderedList().run())}
        {btn(state?.task, trK("Aufgabenliste"), <ListChecks size={16} />, () => editor.chain().focus().toggleTaskList().run())}
        {btn(state?.codeBlock, trK("Codeblock"), <SquareCode size={16} />, () => toggleCodeBlock(editor))}
        {btn(state?.link, state?.link ? trK("Link bearbeiten") : trK("Link einfügen"), <Link2 size={16} />, link.start)}
      </div>
      <LinkBar editor={editor} onEdit={link.start} />
      {link.dialog}
    </>
  );
}

/** Cursor einer anderen Person: wie der Standard, aber für Screenreader ausgeblendet (Namen stehen über dem Editor) */
function caret(user: Record<string, unknown>): HTMLElement {
  const color = typeof user.color === 'string' ? user.color : '#666';
  const el = document.createElement('span');
  el.className = 'collaboration-carets__caret';
  el.setAttribute('aria-hidden', 'true');
  el.style.borderColor = color;
  const label = document.createElement('div');
  label.className = 'collaboration-carets__label';
  label.style.backgroundColor = color;
  label.textContent = typeof user.name === 'string' ? user.name : '';
  el.append(document.createTextNode('\u2060'), label, document.createTextNode('\u2060'));
  return el;
}

/**
 * 0.48: Beschreibung gemeinsam bearbeiten. Text und Cursor der anderen erscheinen sofort, gespeichert
 * wird auf dem Server (kein „Speichern“ nötig). `generation` wechselt, wenn das Dokument ersetzt wurde.
 */
export function CollabEditor({
  session,
  generation,
  user,
  onDone,
  autoFocus,
}: {
  session: CollabSession;
  generation: number;
  user: { name: string; color: string };
  onDone?: () => void;
  autoFocus?: boolean;
}) {
  const cb = useRef({ onDone });
  cb.current = { onDone };
  const editor = useEditor(
    {
      immediatelyRender: true,
      editable: true,
      extensions: [
        ...extensions(true, true),
        Collaboration.configure({ document: session.doc, field: FRAGMENT }),
        CollaborationCaret.configure({ provider: { awareness: session.awareness }, user, render: caret }),
      ],
      editorProps: {
        attributes: {
          class: 'kaba-prose min-h-32 px-3 py-2.5 outline-none text-base sm:text-sm leading-relaxed',
          'aria-label': trK("Beschreibung bearbeiten (gemeinsam)"),
          'aria-multiline': 'true',
        },
        handleKeyDown: (_view, e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            cb.current.onDone?.();
            return true;
          }
          return false;
        },
      },
    },
    [session, generation],
  );
  useEffect(() => {
    if (!autoFocus || !editor) return;
    const t = requestAnimationFrame(() => editor.commands.focus('end'));
    // Wurde das Dokument ersetzt, setzt der Dialog den Fokus beim Entfernen des alten Editors kurz danach
    // auf sich selbst – dann zurückholen (aber nie aus einem anderen Eingabefeld wegnehmen)
    const later = setTimeout(() => {
      const a = document.activeElement;
      if (!a || a === document.body || a.getAttribute('role') === 'dialog') editor.commands.focus('end');
    }, 150);
    return () => {
      cancelAnimationFrame(t);
      clearTimeout(later);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor]);
  if (!editor) return null;
  return (
    <div className="rounded-lg border border-[var(--line)] focus-within:border-accent">
      <Toolbar editor={editor} />
      <EditorContent editor={editor} />
    </div>
  );
}
