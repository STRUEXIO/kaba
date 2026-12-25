import { beforeAll, expect, it } from 'vitest';
import { FORM_TEMPLATES, type FormDefinition } from '@kaba/shared';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

dbDescribe('English form templates', () => {
  let owner: ReturnType<typeof client>;
  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    const user = await createUser('owner@example.org', { first: true, name: 'Owner' });
    owner = client(app, user.cookie + '; kaba_lang=en');
  });

  for (const tpl of FORM_TEMPLATES) {
    it(`resolves named references and simulates ${tpl.key} in English`, async () => {
      const board = await owner.post<{ id: string }>('/api/boards', { title: 'Review', templateId: 'builtin:empty' });
      expect(board.status).toBe(201);
      const path = '/api/boards/' + board.data.id;
      const snapshot = await owner.get<{ columns: { id: string }[] }>(path);
      const form = await owner.post<{ id: string }>(path + '/forms', {
        title: 'Test form', template: tpl.key, columnId: snapshot.data.columns[0]!.id,
      });
      expect(form.status).toBe(201);
      const url = '/api/forms/' + form.data.id;
      const { draft } = (await owner.get<{ draft: FormDefinition }>(url)).data;
      expect(JSON.stringify(draft)).not.toMatch(/"(label|field|col):/);
      const { issues } = (await owner.post<{ issues: { blocking: boolean; where: string }[] }>(url + '/check')).data;
      expect(issues.filter(i => i.blocking && i.where !== 'access')).toEqual([]);
      for (const example of draft.tests) {
        const sim = await owner.post<{ card: { title: string } | null; issues: { message: string }[] }>(url + '/simulate', {
          definition: draft, answers: example.answers,
        });
        expect(sim.status).toBe(200);
        expect(sim.data.issues.filter(i => !/\bfiles?\b/i.test(i.message))).toEqual([]);
        expect(sim.data.card?.title).toBeTruthy();
      }
    });
  }
});
