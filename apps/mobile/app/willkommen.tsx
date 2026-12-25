import { switchLanguage } from '../src/language';
import { trK } from '../src/locale';
import { router } from 'expo-router';
import { ScrollView, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Button } from '../src/ui/kit';
import { useTheme } from '../src/ui/theme';

export default function Welcome() {
  const t = useTheme();
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: t.bg }}>
      <ScrollView contentContainerStyle={{ flexGrow: 1, justifyContent: 'center', padding: 24, gap: 28 }}>
        <View style={{ gap: 12 }}>
          <View style={{ width: 64, height: 64, borderRadius: 18, backgroundColor: t.accent, alignItems: 'center', justifyContent: 'center' }}>
            <Text style={{ color: t.onAccent, fontSize: 30, fontWeight: '700' }} accessibilityElementsHidden>
              ▦
            </Text>
          </View>
          <Text accessibilityRole="header" style={{ color: t.ink, fontSize: 34, fontWeight: '700' }}>
            KaBa
          </Text>
          <Text style={{ color: t.inkSoft, fontSize: 17, lineHeight: 24 }}>
            {trK("Verbinde die App mit dem KaBa-Server deines Teams. Die Adresse bekommst du von der Person, die KaBa bei euch betreibt – zum Beispiel kanban.firma.de.")}
          </Text>
          <Text style={{ color: t.inkSoft, fontSize: 15, lineHeight: 21 }}>{trK("Deine Daten bleiben auf diesem Server. Du kannst mehrere Server verbinden und jederzeit wechseln.")}</Text>
        </View>
        <Button t={t} title={trK("Server hinzufügen")} onPress={() => router.push('/verbindung-neu')} />
        <Button kind="secondary" t={t} title="Deutsch / English" onPress={() => void switchLanguage()} />
      </ScrollView>
    </SafeAreaView>
  );
}
