import { beforeAll, expect, it } from 'vitest';
import { FORM_TEMPLATES, TEMPLATE_CATALOG, type FormDefinition } from '@kaba/shared';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

/** 0.77: Board-Vorlagen bringen passende Formulare als Entwurf mit – Verweise aufgelöst, prüf- und veröffentlichbar */
dbDescribe('Vorlagen mit Formularentwurf (0.77)', () => {
  let o: ReturnType<typeof client>;
  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    o = client(app, (await createUser('owner@example.com', { first: true, name: 'Olga' })).cookie);
  });

  const withForms = TEMPLATE_CATALOG.filter((t) => t.data.forms?.length);

  it('Dreizehn Board-Vorlagen bringen ein Formular mit', () => {
    expect(withForms.map((t) => t.id).sort()).toEqual(
      ['bugs', 'competition', 'conference', 'editorial', 'expenses', 'graphic', 'invoices', 'itsupport', 'members', 'newsletter', 'orders', 'print', 'requests'].map((x) => `builtin:${x}`).sort(),
    );
  });

  for (const t of withForms)
    it(`${t.id}: Entwurf, keine offenen Verweise, Prüfung ohne Fehler, Testfälle ergeben eine Karte`, async () => {
      const b = await o.post<{ id: string }>('/api/boards', { title: t.name, templateId: t.id, withCards: false });
      expect(b.status, JSON.stringify(b.data)).toBe(201);
      const forms = (await o.get<{ forms: { id: string; title: string; status: string }[] }>(`/api/boards/${b.data.id}/forms`)).data.forms;
      expect(forms.map((f) => [f.title, f.status])).toEqual([[t.data.forms![0]!.title, 'draft']]);
      const detail = (await o.get<{ draft: FormDefinition; board: { labels: { id: string; name: string }[]; fields: { id: string; name: string }[] } }>(`/api/forms/${forms[0]!.id}`)).data;
      const json = JSON.stringify(detail.draft);
      expect(json, 'Platzhalter aufgelöst').not.toMatch(/"(label|field|col):/);
      // Nichts doppelt angelegt: jedes benötigte Label genau einmal
      const ft = FORM_TEMPLATES.find((x) => x.key === t.data.forms![0]!.template)!;
      for (const l of ft.needs.labels) expect(detail.board.labels.filter((x) => x.name === l.name), l.name).toHaveLength(1);
      for (const f of ft.needs.fields) expect(detail.board.fields.filter((x) => x.name === f.name), f.name).toHaveLength(1);
      const check = (await o.post<{ issues: { blocking: boolean; message: string }[] }>(`/api/forms/${forms[0]!.id}/check`)).data.issues;
      // Offen ist nur der Zugang – den legt die Person beim Veröffentlichen bewusst fest
      expect(check.filter((i) => i.blocking && (i as { where?: string }).where !== 'access'), JSON.stringify(check)).toEqual([]);
      for (const tc of detail.draft.tests) {
        const sim = await o.post<{ issues: unknown[]; card: { title: string; labelIds?: string[] } | null }>(`/api/forms/${forms[0]!.id}/simulate`, { definition: detail.draft, answers: tc.answers });
        expect(sim.status, JSON.stringify(sim.data)).toBe(200);
        // Dateien lassen sich in Testfällen nicht hochladen – wie beim Veröffentlichen (`runFormTests`) zählen sie nicht
        expect((sim.data.issues as { message: string }[]).filter((i) => !/Datei/.test(i.message)), `${t.id}: ${tc.name}`).toEqual([]);
        expect(sim.data.card?.title, `${t.id}: ${tc.name}`).toBeTruthy();
      }
    });
});
