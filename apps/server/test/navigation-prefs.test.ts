import { beforeAll, expect, it } from 'vitest';
import type { Me, NavigationPrefs } from '@kaba/shared';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

dbDescribe('Persönliche Navigation', () => {
  let app: Awaited<ReturnType<typeof makeApp>>;
  let owner: Awaited<ReturnType<typeof createUser>>;
  let other: Awaited<ReturnType<typeof createUser>>;
  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    owner = await createUser('navigation@example.com', { first: true });
    other = await createUser('other-navigation@example.com');
  });
  it('aktiviert beide Bereiche bei neuen und bisher unkonfigurierten Konten', async () => {
    expect((await client(app, owner.cookie).get<Me>('/api/me')).data.navigationPrefs).toEqual({ showOverview: true, showPlanning: true });
  });
  it('speichert pro Konto, erhält den anderen Schalter und die Darstellung', async () => {
    const a = client(app, owner.cookie);
    await a.put('/api/me/appearance', { theme: 'dark', hideDecor: true });
    expect((await a.put<NavigationPrefs>('/api/me/navigation-prefs', { showOverview: false })).data).toEqual({ showOverview: false, showPlanning: true });
    expect((await a.put<NavigationPrefs>('/api/me/navigation-prefs', { showPlanning: false })).data).toEqual({ showOverview: false, showPlanning: false });
    const reread = (await client(app, owner.cookie).get<Me>('/api/me')).data;
    expect(reread.navigationPrefs).toEqual({ showOverview: false, showPlanning: false });
    expect(reread.appearance).toEqual({ theme: 'dark', hideDecor: true });
    expect((await client(app, other.cookie).get<Me>('/api/me')).data.navigationPrefs).toEqual({ showOverview: true, showPlanning: true });
    await a.put('/api/me/appearance', { theme: 'light', hideDecor: false });
    expect((await a.get<Me>('/api/me')).data.navigationPrefs).toEqual({ showOverview: false, showPlanning: false });
  });
  it('verliert bei parallelen Änderungen verschiedener Schalter nichts', async () => {
    const a = client(app, owner.cookie);
    await Promise.all([
      a.put('/api/me/navigation-prefs', { showOverview: true }),
      a.put('/api/me/navigation-prefs', { showPlanning: true }),
    ]);
    expect((await a.get<Me>('/api/me')).data.navigationPrefs).toEqual({ showOverview: true, showPlanning: true });
  });
  it('weist ungültige Angaben und unberechtigte Änderungen zurück', async () => {
    const a = client(app, owner.cookie);
    for (const body of [{}, { showOverview: 'false' }, { showOverview: false, userId: other.id }, { unrelated: false }]) {
      expect((await a.put('/api/me/navigation-prefs', body)).status).toBe(400);
    }
    expect((await client(app).put('/api/me/navigation-prefs', { showOverview: false })).status).toBe(401);
  });
});
