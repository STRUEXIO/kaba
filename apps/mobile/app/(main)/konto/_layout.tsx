import { trK } from '../../../src/locale';
import { Stack } from 'expo-router';
import { useActive } from '../../../src/state/connections';
import { useTheme } from '../../../src/ui/theme';

export default function AccountStack() {
  const { connection } = useActive();
  const t = useTheme(connection.accent);
  return (
    <Stack screenOptions={{ headerTintColor: t.accentText, contentStyle: { backgroundColor: t.bg } }}>
      <Stack.Screen name="index" options={{ title: trK("Konto"), headerLargeTitle: true }} />
    </Stack>
  );
}
