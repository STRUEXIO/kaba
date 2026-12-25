import { uiRegion } from '@kaba/shared/native';
import { trK } from '../../src/locale';
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Alert,
  AppState,
  Modal,
  RefreshControl,
  ScrollView,
  Switch,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import * as WebBrowser from 'expo-web-browser';
import {
  planAddDays,
  planLocal,
  planZonedTimes,
  planItemInterval,
  planMidnight,
  type PlanTimeline,
  type PlanBlock,
  type PlanSource,
} from '@kaba/shared/native';
import { useActive } from '../../src/state/connections';
import { Button, Field, Notice } from '../../src/ui/kit';
import { useTheme } from '../../src/ui/theme';
import { newId } from '../../src/platform/device';

const ROOT = '/api/me/planning';
const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const label = (d: string) =>
  new Date(d + 'T12:00:00Z').toLocaleDateString(uiRegion(), {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  });
type Draft = {
  id: string;
  version: number;
  taskId: string | null;
  title: string;
  kind: PlanBlock['kind'];
  day: string;
  time: string;
  minutes: string;
  state: PlanBlock['state'];
};
export default function PlanningScreen() {
  const { api, connection } = useActive();
  const t = useTheme(connection.accent);
  const [day, setDay] = useState(() => planLocal(Date.now(), zone()).day);
  const [week, setWeek] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [settings, setSettings] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState('');
  const from = week
    ? planAddDays(day, -((new Date(day + 'T12:00Z').getUTCDay() + 6) % 7))
    : day;
  const to = planAddDays(from, week ? 7 : 1);
  const q = useQuery({
    queryKey: ['planning', connection.id, from, to],
    queryFn: () =>
      api.get<PlanTimeline>(
        `${ROOT}?${new URLSearchParams({ from, to, zone: zone() })}`,
      ),
    refetchInterval: 30000,
    gcTime: 0,
    staleTime: 0,
  });
  const data = q.data;
  const z = data?.zone ?? zone();
  useEffect(() => {
    void api.post(ROOT + '/sync', { from, to, zone: zone() }).catch(() => {});
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') void q.refetch();
    });
    return () => sub.remove();
  }, [api, from, to]);
  const run = async (fn: () => Promise<unknown>) => {
    setError('');
    setBusy(true);
    try {
      await fn();
      await q.refetch();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const add = (start?: string, taskId: string | null = null) => {
    const local = start ? planLocal(start, z) : { day, time: '09:00' };
    setDraft({
      id: newId(),
      version: 0,
      taskId,
      title: '',
      kind: taskId ? 'task' : 'focus',
      day: local.day,
      time: local.time,
      minutes: String(
        data?.candidates.find((c) => c.id === taskId)?.estimate ?? 30,
      ),
      state: 'planned',
    });
  };
  const edit = (b: PlanBlock) => {
    const l = planLocal(b.start, z);
    setDraft({
      id: b.id,
      version: b.version,
      taskId: b.taskId,
      title: b.title,
      kind: b.kind,
      day: l.day,
      time: l.time,
      minutes: String((Date.parse(b.end) - Date.parse(b.start)) / 60000),
      state: b.state,
    });
  };
  const save = (chosen?: string) =>
    run(async () => {
      if (!draft) return;
      const times = planZonedTimes(draft.day, draft.time, z);
      if (!times.length)
        throw new Error(
          trK("Diese Ortszeit existiert nicht. Bitte Datum und Uhrzeit prüfen."),
        );
      if (times.length > 1 && !chosen) {
        Alert.alert(
          trK("Doppelte Uhrzeit"),
          trK("Die Uhrzeit kommt zweimal vor. Welches Vorkommen möchtest du?"),
          [
            { text: trK("Erstes Vorkommen"), onPress: () => void save(times[0]) },
            { text: trK("Zweites Vorkommen"), onPress: () => void save(times[1]) },
            { text: trK("Abbrechen"), style: 'cancel' },
          ],
        );
        return;
      }
      const start = chosen ?? times[0]!;
      const minutes = Number(draft.minutes);
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440)
        throw new Error(trK("Dauer: 1 bis 1440 Minuten."));
      const body = {
        opId: newId(),
        id: draft.id,
        expectedVersion: draft.version,
        taskId: draft.taskId,
        title: draft.taskId ? '' : draft.title,
        kind: draft.kind,
        start,
        end: new Date(Date.parse(start) + minutes * 60000).toISOString(),
        zone: z,
        state: draft.state,
      };
      const preview = await api.post<{
        conflicts: { title: string }[];
        incomplete: boolean;
        confirmation: string;
      }>(ROOT + '/preview', body);
      const commit = async () => {
        await api.put(`${ROOT}/blocks/${draft.id}`, {
          ...body,
          confirmation: preview.confirmation,
        });
        setDraft(null);
      };
      if (
        draft.state === 'planned' &&
        (preview.incomplete || preview.conflicts.length)
      ) {
        Alert.alert(
          trK("Zeit prüfen"),
          preview.incomplete
            ? trK("Verfügbarkeit ist unvollständig.")
            : preview.conflicts.map((c) => c.title).join('\n'),
          [
            { text: trK("Abbrechen"), style: 'cancel' },
            { text: trK("Trotzdem einplanen"), onPress: () => void run(commit) },
          ],
        );
      } else await commit();
    });
  const sourceSave = (s: PlanSource, enabled: boolean) =>
    run(() =>
      api.put(`${ROOT}/sources/${s.id}`, {
        opId: newId(),
        expectedVersion: s.version,
        enabled,
        display: s.display,
        blocksTime: s.blocksTime,
        allDayPolicy: s.allDayPolicy,
        useBuffer: s.useBuffer,
        color: s.color,
        zone: s.zone,
      }),
    );
  const txt = { color: t.ink, fontSize: 16 };
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: t.bg }}>
      <ScrollView
        contentContainerStyle={{ padding: 16, gap: 16 }}
        refreshControl={
          <RefreshControl
            refreshing={q.isRefetching}
            onRefresh={() => void q.refetch()}
            tintColor={t.ink}
          />
        }
      >
        <Text
          accessibilityRole="header"
          style={{ ...txt, fontSize: 28, fontWeight: '700' }}
        >
          {trK("Tagesplanung")}
        </Text>
        <Text style={{ color: t.inkSoft }}>{trK("Nur für dich ·")} {z}</Text>
        <View style={{ flexDirection: 'row', gap: 8 }}>
          <Button
            t={t}
            kind="secondary"
            title="‹"
            onPress={() => setDay(planAddDays(day, week ? -7 : -1))}
          />
          <Button
            t={t}
            kind="secondary"
            title={trK("Heute")}
            onPress={() => setDay(planLocal(Date.now(), z).day)}
          />
          <Button
            t={t}
            kind="secondary"
            title="›"
            onPress={() => setDay(planAddDays(day, week ? 7 : 1))}
          />
          <Button
            t={t}
            kind="secondary"
            title={week ? trK("Tag") : trK("Woche")}
            onPress={() => setWeek(!week)}
          />
        </View>
        <View style={{ flexDirection: 'row', gap: 8 }}>
          <Button
            t={t}
            title={trK("+ Zeitblock")}
            disabled={!data}
            onPress={() => add()}
          />
          <Button
            t={t}
            kind="secondary"
            title={trK("Kalender & Zeiten")}
            disabled={!data}
            onPress={() => setSettings(true)}
          />
        </View>
        {q.error && (
          <Notice t={t} kind="error">
            {q.error.message}
          </Notice>
        )}
        {error && (
          <Notice t={t} kind="error">
            {error}
          </Notice>
        )}
        {!data && !q.error && (
          <Text style={txt}>{trK("Tagesplanung wird geladen …")}</Text>
        )}
        {data && !data.prefs.confirmed && (
          <Notice t={t} kind="warn">
            {trK("Bestätige zuerst deine Arbeitszeiten unter „Kalender & Zeiten“.")}
          </Notice>
        )}
        {data?.warnings.map((w) => (
          <Notice t={t} kind="warn" key={w}>
            {w}
          </Notice>
        ))}
        {data?.days.map((d) => (
          <View key={d.day} style={{ gap: 8 }}>
            <Text
              accessibilityRole="header"
              style={{ ...txt, fontWeight: '700', fontSize: 20 }}
            >
              {label(d.day)}
            </Text>
            {data.items
              .filter(
                (i) =>
                  !i.hidden &&
                  (() => {
                    const span = planItemInterval(i, z);
                    return (
                      !!span &&
                      span.start < planMidnight(planAddDays(d.day, 1), z) &&
                      (span.start === span.end ? span.start >= planMidnight(d.day, z) : span.end > planMidnight(d.day, z))
                    );
                  })(),
              )
              .sort((a, b) => (a.start ?? '').localeCompare(b.start ?? ''))
              .map((i) => (
                <View
                  key={i.id}
                  style={{
                    padding: 12,
                    borderRadius: 12,
                    backgroundColor: t.panel,
                    borderStartWidth: 4,
                    borderStartColor: i.color,
                    gap: 4,
                  }}
                >
                  <Text style={{ color: t.inkSoft }}>
                    {i.start
                      ? i.start === i.end ? planLocal(i.start, z).time : `${planLocal(i.start, z).time} – ${i.end ? planLocal(i.end, z).time : '?'}`
                      : trK("Ganztägig")}{' '}
                    · {i.context}
                  </Text>
                  <Text style={{ ...txt, fontWeight: '600' }}>{i.kind === 'taskDate' ? `${i.taskDate === 'start' ? 'Start' : trK("Frist")} · ` : ''}{i.title}</Text>
                  {i.kind === 'taskDate' && <Text style={{ color: t.inkSoft }}>{trK("Datum der Aufgabe · belegt keine Arbeitszeit")}</Text>}
                  {i.block ? (
                    <Button
                      t={t}
                      kind="plain"
                      title={trK("Bearbeiten")}
                      onPress={() => edit(i.block!)}
                    />
                  ) : i.location ? (
                    <Text style={txt}>{i.location}</Text>
                  ) : null}
                </View>
              ))}
            {!q.isError &&
              d.gaps.map((g) => (
                <Button
                  key={g.start}
                  t={t}
                  kind="secondary"
                  title={trK("+ {0} – {1} · {2} Min. frei", planLocal(g.start, z).time, planLocal(g.end, z).time, g.minutes)}
                  onPress={() => add(g.start)}
                />
              ))}
          </View>
        ))}
        {data && (
          <>
            <Text
              accessibilityRole="header"
              style={{ ...txt, fontSize: 20, fontWeight: '700' }}
            >
              {trK("Aufgaben einplanen")}
            </Text>
            <Field
              t={t}
              label={trK("Aufgaben suchen")}
              value={search}
              onChangeText={setSearch}
            />
            {data.candidates
              .filter((c) =>
                (c.title + ' ' + c.context)
                  .toLocaleLowerCase()
                  .includes(search.toLocaleLowerCase()),
              )
              .map((c) => (
                <View
                  key={c.id}
                  style={{
                    padding: 12,
                    backgroundColor: t.panel,
                    borderRadius: 12,
                    gap: 4,
                  }}
                >
                  <Text style={txt}>{c.title}</Text>
                  <Text style={{ color: t.inkSoft }}>{c.context}</Text>
                  <Button
                    t={t}
                    kind="plain"
                    title={trK("Einplanen")}
                    onPress={() => add(undefined, c.id)}
                  />
                </View>
              ))}
          </>
        )}
      </ScrollView>
      <Modal
        visible={!!draft}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setDraft(null)}
      >
        <SafeAreaView style={{ flex: 1, backgroundColor: t.bg }}>
          <ScrollView contentContainerStyle={{ padding: 24, gap: 16 }}>
            <Text
              accessibilityRole="header"
              style={{ ...txt, fontSize: 24, fontWeight: '700' }}
            >
              {trK("Zeitblock")}
            </Text>
            {draft && (
              <>
                {draft.taskId ? (
                  <Text style={txt}>
                    {data?.candidates.find((c) => c.id === draft.taskId)
                      ?.title ?? draft.title}
                  </Text>
                ) : (
                  <Field
                    t={t}
                    label={trK("Titel")}
                    value={draft.title}
                    onChangeText={(title) => setDraft({ ...draft, title })}
                  />
                )}
                <Field
                  t={t}
                  label={trK("Datum (JJJJ-MM-TT)")}
                  value={draft.day}
                  onChangeText={(day) => setDraft({ ...draft, day })}
                />
                <Field
                  t={t}
                  label={trK("Beginn (HH:MM)")}
                  value={draft.time}
                  onChangeText={(time) => setDraft({ ...draft, time })}
                />
                <Field
                  t={t}
                  label={trK("Dauer in Minuten")}
                  keyboardType="number-pad"
                  value={draft.minutes}
                  onChangeText={(minutes) => setDraft({ ...draft, minutes })}
                />
                {!draft.taskId && (
                  <View
                    style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}
                  >
                    {(['focus', 'break', 'travel', 'other'] as const).map(
                      (kind, n) => (
                        <Button
                          key={kind}
                          t={t}
                          kind={draft.kind === kind ? 'primary' : 'secondary'}
                          title={[trK("Fokus"), 'Pause', trK("Wegzeit"), trK("Sonstiges")][n]!}
                          onPress={() => setDraft({ ...draft, kind })}
                        />
                      ),
                    )}
                  </View>
                )}
                <Text style={{ color: t.inkSoft }}>
                  {trK("Durchgeführt ändert weder Aufgabe noch Zeiterfassung.")}
                </Text>
                <View style={{ gap: 8 }}>
                  {(
                    ['planned', 'performed', 'skipped', 'inactive'] as const
                  ).map((state, n) => (
                    <Button
                      key={state}
                      t={t}
                      kind={draft.state === state ? 'primary' : 'secondary'}
                      title={
                        [trK("Geplant"), trK("Durchgeführt"), trK("Ausgelassen"), trK("Inaktiv")][
                          n
                        ]!
                      }
                      onPress={() => setDraft({ ...draft, state })}
                    />
                  ))}
                </View>
                {error && (
                  <Notice t={t} kind="error">
                    {error}
                  </Notice>
                )}
                <Button
                  t={t}
                  title={trK("Speichern")}
                  busy={busy}
                  onPress={() => void save()}
                />
                {draft.version > 0 && (
                  <Button
                    t={t}
                    kind="danger"
                    title={trK("Zeitblock entfernen")}
                    onPress={() =>
                      void run(async () => {
                        await api.del(`${ROOT}/blocks/${draft.id}`, {
                          opId: newId(),
                          expectedVersion: draft.version,
                        });
                        setDraft(null);
                      })
                    }
                  />
                )}
                <Button
                  t={t}
                  kind="secondary"
                  title={trK("Schließen")}
                  onPress={() => setDraft(null)}
                />
              </>
            )}
          </ScrollView>
        </SafeAreaView>
      </Modal>
      <Modal
        visible={settings}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setSettings(false)}
      >
        <SafeAreaView style={{ flex: 1, backgroundColor: t.bg }}>
          <ScrollView contentContainerStyle={{ padding: 24, gap: 16 }}>
            <Text
              accessibilityRole="header"
              style={{ ...txt, fontSize: 24, fontWeight: '700' }}
            >
              {trK("Kalender & Arbeitszeiten")}
            </Text>
            <Text style={txt}>
              {trK("Private und geschäftliche Kalenderkonten werden gemeinsam berücksichtigt. Termine bleiben nur für dich sichtbar.")}
            </Text>
            {data?.connections.map((c) => (
              <View
                key={c.id}
                style={{
                  gap: 8,
                  padding: 16,
                  backgroundColor: t.panel,
                  borderRadius: 12,
                }}
              >
                <Text style={{ ...txt, fontWeight: '700' }}>{c.name}</Text>
                <Text style={{ color: t.inkSoft }}>{c.account}</Text>
                {c.sources.map((s) => (
                  <View key={s.id} style={{ gap: 4 }}>
                    <View
                      style={{
                        flexDirection: 'row',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                      }}
                    >
                      <Text style={{ ...txt, flex: 1 }}>{s.name}</Text>
                      <Switch
                        accessibilityLabel={trK("{0} importieren", s.name)}
                        disabled={busy}
                        value={s.enabled}
                        onValueChange={(v) => void sourceSave(s, v)}
                      />
                    </View>
                    <Text style={{ color: t.inkSoft }}>
                      {s.error ??
                        (s.health === 'ready'
                          ? trK("Aktuell")
                          : trK("Stand noch nicht vollständig"))}
                    </Text>
                  </View>
                ))}
              </View>
            ))}
            <Button
              t={t}
              title={trK("Kalenderkonten verbinden und verwalten")}
              onPress={() =>
                void WebBrowser.openBrowserAsync(api.url('/?ort=planung'))
              }
            />
            <Text style={{ color: t.inkSoft }}>
              {trK("Die vollständigen Kalendereinstellungen öffnen sich im Browser dieser Instanz. Melde dich dort mit demselben Konto an; Zugangsdaten werden nicht in Links übertragen.")}
            </Text>
            {data && !data.prefs.confirmed && (
              <Button
                t={t}
                title={trK("Montag bis Freitag, 09–17 Uhr bestätigen")}
                busy={busy}
                onPress={() =>
                  void run(async () => {
                    const { version, ...prefs } = data.prefs;
                    await api.put(ROOT + '/prefs', {
                      ...prefs,
                      confirmed: true,
                      opId: newId(),
                      expectedVersion: version,
                    });
                  })
                }
              />
            )}
            <Button
              t={t}
              kind="secondary"
              title={trK("Arbeitszeiten und Ausnahmen im Browser ändern")}
              onPress={() =>
                void WebBrowser.openBrowserAsync(api.url('/?ort=planung'))
              }
            />
            <Button
              t={t}
              kind="secondary"
              title={trK("Jetzt aktualisieren")}
              busy={busy}
              onPress={() =>
                void run(() => api.post(ROOT + '/sync', { from, to, zone: z }))
              }
            />
            {error && (
              <Notice t={t} kind="error">
                {error}
              </Notice>
            )}
            <Button
              t={t}
              kind="secondary"
              title={trK("Schließen")}
              onPress={() => setSettings(false)}
            />
          </ScrollView>
        </SafeAreaView>
      </Modal>
    </SafeAreaView>
  );
}
