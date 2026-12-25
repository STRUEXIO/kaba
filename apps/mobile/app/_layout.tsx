import { trK } from '../src/locale';
// Vollständiges URL/URLSearchParams vor allem anderen (Hermes kennt nur Teile davon)
import 'react-native-url-polyfill/auto';
import '../src/language';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { ConnectionsProvider } from '../src/state/connections';
import { useTheme } from '../src/ui/theme';

export default function RootLayout() {
  const t = useTheme();
  return (
    <GestureHandlerRootView style={{ flex: 1, backgroundColor: t.bg }}>
      <ConnectionsProvider>
        <StatusBar style="auto" />
        <Stack screenOptions={{ contentStyle: { backgroundColor: t.bg }, headerTintColor: t.accentText }}>
          <Stack.Screen name="index" options={{ headerShown: false }} />
          <Stack.Screen name="willkommen" options={{ headerShown: false }} />
          <Stack.Screen name="(main)" options={{ headerShown: false }} />
          <Stack.Screen name="verbindung-neu" options={{ presentation: 'modal', title: trK("Server hinzufügen") }} />
          <Stack.Screen name="verbindungen" options={{ presentation: 'formSheet', title: trK("Verbindungen"), sheetAllowedDetents: [0.6, 1], sheetGrabberVisible: true }} />
        </Stack>
      </ConnectionsProvider>
    </GestureHandlerRootView>
  );
}
