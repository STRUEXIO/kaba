import { trK } from '../src/locale';
import { router } from 'expo-router';
import { ScrollView, Text, View } from 'react-native';
import { displayName, hostOf } from '../src/core/connections';
import { useConnections } from '../src/state/connections';
import { Button, Group, Row } from '../src/ui/kit';
import { useTheme } from '../src/ui/theme';

/** Instanzwechsler: Name, Server, Konto; ein Wechsel meldet nichts ab und verwirft keine Daten */
export default function Connections() {
  const { connections, active, activate } = useConnections();
  const t = useTheme(active?.accent);
  return (
    <ScrollView style={{ backgroundColor: t.bg }} contentContainerStyle={{ padding: 16, gap: 20 }}>
      <Group t={t}>
        {connections.map((c, i) => (
          <Row
            key={c.id}
            t={t}
            title={displayName(c)}
            subtitle={`${hostOf(c)} · ${c.account.email}${c.signedIn ? '' : ' · abgemeldet'}`}
            last={i === connections.length - 1}
            accessibilityHint={c.id === active?.id ? trK("Aktive Verbindung") : trK("Zu dieser Verbindung wechseln")}
            right={
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                <View style={{ width: 12, height: 12, borderRadius: 6, backgroundColor: c.accent ?? t.line }} />
                {c.id === active?.id && <Text style={{ color: t.accentText, fontSize: 18 }}>✓</Text>}
              </View>
            }
            onPress={() => {
              void activate(c.id).then(() => {
                router.back();
                router.replace('/boards');
              });
            }}
          />
        ))}
      </Group>
      <Button t={t} kind="secondary" title={trK("Server hinzufügen")} onPress={() => router.push('/verbindung-neu')} />
    </ScrollView>
  );
}
