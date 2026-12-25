import { trK } from '../../src/locale';
import { router } from 'expo-router';
import { NativeTabs } from 'expo-router/native-tabs';
import { ScrollView, Text } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { displayName } from '../../src/core/connections';
import { ActiveConnection, useConnections } from '../../src/state/connections';
import { Button } from '../../src/ui/kit';
import { useTheme } from '../../src/ui/theme';

export default function MainLayout() {
  const { active } = useConnections();
  const t = useTheme(active?.accent);
  if (!active) return null;
  // Sitzung abgelaufen oder widerrufen: Daten bleiben, aber nur dasselbe Konto darf weitermachen
  if (!active.signedIn)
    return (
      <SafeAreaView style={{ flex: 1, backgroundColor: t.bg }}>
        <ScrollView contentContainerStyle={{ flexGrow: 1, justifyContent: 'center', padding: 24, gap: 16 }}>
          <Text accessibilityRole="header" style={{ color: t.ink, fontSize: 28, fontWeight: '700' }}>
            {displayName(active)}
          </Text>
          <Text style={{ color: t.inkSoft, fontSize: 17, lineHeight: 24 }}>
            {trK("Du bist auf diesem Server nicht mehr angemeldet (")}{active.account.email}{trK("). Melde dich erneut an, um weiterzuarbeiten.")}
          </Text>
          <Button t={t} title={trK("Erneut anmelden")} onPress={() => router.push({ pathname: '/verbindung-neu', params: { reauth: active.id } })} />
          <Button t={t} kind="secondary" title={trK("Anderen Server wählen")} onPress={() => router.push('/verbindungen')} />
        </ScrollView>
      </SafeAreaView>
    );
  return (
    <ActiveConnection>
      <NativeTabs tintColor={t.accent}>
        <NativeTabs.Trigger name="boards">
          <NativeTabs.Trigger.Label>Boards</NativeTabs.Trigger.Label>
          <NativeTabs.Trigger.Icon sf={{ default: 'square.grid.2x2', selected: 'square.grid.2x2.fill' }} md="dashboard" />
        </NativeTabs.Trigger>
        <NativeTabs.Trigger name="planung">
          <NativeTabs.Trigger.Label>{trK("Mein Tag")}</NativeTabs.Trigger.Label>
          <NativeTabs.Trigger.Icon sf={{ default: 'calendar', selected: 'calendar' }} md="calendar_today" />
        </NativeTabs.Trigger>
        <NativeTabs.Trigger name="konto">
          <NativeTabs.Trigger.Label>{trK("Konto")}</NativeTabs.Trigger.Label>
          <NativeTabs.Trigger.Icon sf={{ default: 'person.crop.circle', selected: 'person.crop.circle.fill' }} md="account_circle" />
        </NativeTabs.Trigger>
      </NativeTabs>
    </ActiveConnection>
  );
}
