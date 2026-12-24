import { router } from 'expo-router';
import Constants from 'expo-constants';
import { Alert, ScrollView } from 'react-native';
import { displayName, hostOf } from '../../../src/core/connections';
import { manager, useActive, useConnections } from '../../../src/state/connections';
import { Group, Row } from '../../../src/ui/kit';
import { useTheme } from '../../../src/ui/theme';

export default function Account() {
  const { connection } = useActive();
  const { reload } = useConnections();
  const t = useTheme(connection.accent);

  const signOut = () =>
    Alert.alert('Abmelden?', `Du wirst bei ${displayName(connection)} abgemeldet. Die Verbindung bleibt auf diesem Gerät gespeichert.`, [
      { text: 'Abbrechen', style: 'cancel' },
      { text: 'Abmelden', style: 'destructive', onPress: () => void manager.signOut(connection.id).then(reload) },
    ]);
  const remove = () =>
    Alert.alert('Verbindung entfernen?', `${displayName(connection)} und alle Daten dieser Verbindung werden von diesem Gerät gelöscht. Auf dem Server bleibt alles erhalten.`, [
      { text: 'Abbrechen', style: 'cancel' },
      {
        text: 'Entfernen',
        style: 'destructive',
        onPress: () =>
          void manager
            .remove(connection.id)
            .then(reload)
            .then(() => router.replace('/')),
      },
    ]);

  return (
    <ScrollView contentInsetAdjustmentBehavior="automatic" style={{ backgroundColor: t.bg }} contentContainerStyle={{ padding: 16, gap: 24 }}>
      <Group t={t} title="Angemeldet als">
        <Row t={t} title={connection.account.name} subtitle={connection.account.email} last />
      </Group>
      <Group t={t} title="Server">
        <Row t={t} title={displayName(connection)} subtitle={hostOf(connection)} />
        <Row t={t} title="Verbindung wechseln" onPress={() => router.push('/verbindungen')} />
        <Row t={t} title="Weiteren Server hinzufügen" onPress={() => router.push('/verbindung-neu')} last />
      </Group>
      <Group t={t} footer="Abmelden beendet die Sitzung auf dem Server. Entfernen löscht zusätzlich alle Daten dieser Verbindung von diesem Gerät.">
        <Row t={t} title="Abmelden" danger onPress={signOut} />
        <Row t={t} title="Verbindung von diesem Gerät entfernen" danger onPress={remove} last />
      </Group>
      <Group t={t} title="App">
        <Row t={t} title="Version" subtitle={Constants.expoConfig?.version ?? '–'} last />
      </Group>
    </ScrollView>
  );
}
