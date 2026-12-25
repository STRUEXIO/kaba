import { trK } from '../../locale';
/*
 * 0.106: Codeblöcke in Beschreibung und Kommentaren – Knopf in der Leiste, Kopierknopf beim Lesen und Schreiben.
 * Umwandeln aus der Markierung übernommen aus Werft (ADR 0367): nur die markierten Zeilen, nicht der ganze Absatz.
 */
import { useState, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';
import { Extension, type Editor } from '@tiptap/react';
import { Fragment, Slice, type Node as PMNode } from '@tiptap/pm/model';
import { Plugin, TextSelection, type Command } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { copyText } from '../../lib/clipboard';
import { toast } from '../../lib/toast';

const leafText = (n: PMNode) => (n.type.name === 'hardBreak' ? '\n' : n.type.name === 'mention' ? `@${(n.attrs.label as string | null) ?? ''}` : '');

/** Zeilen sind durch Absätze oder weiche Umbrüche getrennt; ohne Markierung gilt die Zeile mit dem Cursor */
const codeBlockFromSelection: Command = (state, dispatch) => {
  const { schema, selection } = state;
  const code = schema.nodes.codeBlock;
  const para = schema.nodes.paragraph;
  const { $from, $to } = selection;
  if (!code || !para || !$from.parent.isTextblock || !$to.parent.isTextblock || $from.parent.type === code) return false;
  let from = $from.start();
  let inFrom = from;
  $from.parent.forEach((child, offset) => {
    const pos = $from.start() + offset;
    if (child.type.name === 'hardBreak' && pos < $from.pos) {
      from = pos;
      inFrom = pos + child.nodeSize;
    }
  });
  let to = $to.end();
  let inTo = to;
  let found = false;
  $to.parent.forEach((child, offset) => {
    const pos = $to.start() + offset;
    if (!found && child.type.name === 'hardBreak' && pos >= $to.pos) {
      found = true;
      inTo = pos;
      to = pos + child.nodeSize;
    }
  });
  // Leerzeilen am Rand nicht stehen lassen – der Codeblock hat eigenen Abstand
  while (from > $from.start() && state.doc.resolve(from).nodeBefore?.type.name === 'hardBreak') from -= 1;
  while (to < $to.end() && state.doc.resolve(to).nodeAfter?.type.name === 'hardBreak') to += 1;
  if (!dispatch) return true;
  const text = state.doc.textBetween(inFrom, inTo, '\n', leafText);
  const block = code.create(null, text ? schema.text(text) : null);
  const tr = state.tr.replace(from, to, new Slice(Fragment.from([para.create(), block, para.create()]), 1, 1));
  // Leere Reste entfernen (rechts nur, wenn danach noch etwas kommt – sonst kann man dort weiterschreiben)
  let codePos = $from.before();
  const left = tr.doc.nodeAt(codePos);
  if (left && left.type !== code) {
    if (left.isTextblock && left.content.size === 0) tr.delete(codePos, codePos + left.nodeSize);
    else codePos += left.nodeSize;
  }
  const placed = tr.doc.nodeAt(codePos);
  if (placed?.type === code) {
    const rightPos = codePos + placed.nodeSize;
    const right = tr.doc.nodeAt(rightPos);
    const $right = tr.doc.resolve(rightPos);
    if (right?.type === para && right.content.size === 0 && $right.index() < $right.parent.childCount - 1) tr.delete(rightPos, rightPos + right.nodeSize);
    tr.setSelection(TextSelection.create(tr.doc, codePos + 1 + placed.content.size));
  }
  dispatch(tr.scrollIntoView());
  return true;
};

/** Zurück in einen Absatz – Zeilen bleiben als Umbrüche erhalten */
const codeBlockToParagraph: Command = (state, dispatch) => {
  const { schema, selection } = state;
  const { $from } = selection;
  const para = schema.nodes.paragraph;
  const br = schema.nodes.hardBreak;
  if (!para || !br || $from.parent.type.name !== 'codeBlock') return false;
  if (!dispatch) return true;
  const inline = $from.parent.textContent.split('\n').flatMap((line, i) => [...(i ? [br.create()] : []), ...(line ? [schema.text(line)] : [])]);
  const pos = $from.before();
  const tr = state.tr.replaceWith(pos, pos + $from.parent.nodeSize, para.create(null, inline));
  tr.setSelection(TextSelection.create(tr.doc, pos + 1 + $from.parentOffset)); // „\n“ und Umbruch sind beide 1 Zeichen lang
  dispatch(tr.scrollIntoView());
  return true;
};

export function toggleCodeBlock(editor: Editor): boolean {
  const { state, view } = editor;
  const run = editor.isActive('codeBlock') ? codeBlockToParagraph : codeBlockFromSelection;
  // In Listen u. Ä., wo die Aufteilung nicht passt, der Weg des Editors
  let done = false;
  try {
    done = run(state, view.dispatch);
  } catch {
    done = editor.commands.toggleCodeBlock();
  }
  view.focus();
  return done;
}

const COPY = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="8" y="8" width="14" height="14" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';
const DONE = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';

async function copyCode(text: string): Promise<boolean> {
  const ok = await copyText(text);
  if (!ok) toast.error(trK("Kopieren hat nicht geklappt. Bitte den Code markieren und von Hand kopieren."));
  return ok;
}

/** Knopf im Editor-DOM (ProseMirror-Widget, kein React) */
function copyWidget(): HTMLElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'kaba-code-copy';
  b.contentEditable = 'false';
  b.setAttribute('aria-label', trK("Code kopieren"));
  b.title = trK("Code kopieren");
  b.innerHTML = COPY;
  b.addEventListener('mousedown', (e) => e.preventDefault());
  b.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    void copyCode(b.closest('pre')?.querySelector('code')?.textContent ?? '').then((ok) => {
      if (!ok) return;
      b.innerHTML = DONE;
      b.dataset.copied = '';
      setTimeout(() => {
        b.innerHTML = COPY;
        delete b.dataset.copied;
      }, 1500);
    });
  });
  return b;
}

/** Kopierknopf an jedem Codeblock und Strg/Cmd+Alt+C. Ändert das Schema nicht (gemeinsames Bearbeiten, Server). */
export const CodeBlockTools = Extension.create({
  name: 'kabaCodeBlockTools',
  priority: 1000,
  addKeyboardShortcuts() {
    return { 'Mod-Alt-c': ({ editor }) => toggleCodeBlock(editor as Editor) };
  },
  addProseMirrorPlugins() {
    return [
      new Plugin({
        props: {
          decorations: (state) => {
            const list: Decoration[] = [];
            state.doc.descendants((n, pos) => {
              // Das Widget steht im <code>; `copyWidget` liest den Text ohne den Knopf (nur ein SVG, kein Text)
              if (n.type.name === 'codeBlock') list.push(Decoration.widget(pos + 1, copyWidget, { side: -1, key: 'kaba-code-copy', ignoreSelection: true, stopEvent: () => true }));
              return !n.isTextblock;
            });
            return DecorationSet.create(state.doc, list);
          },
        },
      }),
    ];
  },
});

/** Codeblock in gelesenen Kommentaren */
export function CopyCode({ text, children }: { text: string; children: ReactNode }) {
  const [done, setDone] = useState(false);
  return (
    <div className="kaba-code">
      {/* Langer Code scrollt in der Zeile – per Tastatur erreichbar */}
      <pre tabIndex={0}>{children}</pre>
      <button
        type="button"
        className="kaba-code-copy"
        aria-label={done ? trK("Code kopiert") : trK("Code kopieren")}
        title={trK("Code kopieren")}
        data-copied={done ? '' : undefined}
        onClick={() =>
          void copyCode(text.replace(/\n$/, '')).then((ok) => {
            if (!ok) return;
            setDone(true);
            setTimeout(() => setDone(false), 1500);
          })
        }
      >
        {done ? <Check size={15} aria-hidden /> : <Copy size={15} aria-hidden />}
      </button>
    </div>
  );
}
