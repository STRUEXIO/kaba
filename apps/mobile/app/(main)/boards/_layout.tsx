import { trK } from '../../../src/locale';
import { router, Stack } from 'expo-router';
import { Pressable, Text } from 'react-native';
import { displayName } from '../../../src/core/connections';
import { useActive } from '../../../src/state/connections';
import { useTheme } from '../../../src/ui/theme';

export default function BoardsStack() {
  const { connection } = useActive();
  const t = useTheme(connection.accent);
  return (
    <Stack screenOptions={{ headerTintColor: t.accentText, contentStyle: { backgroundColor: t.bg }, headerLargeTitleShadowVisible: false }}>
      <Stack.Screen
        name="index"
        options={{
          title: displayName(connection),
          headerLargeTitle: true,
          headerRight: () => (
            <Pressable accessibilityRole="button" accessibilityLabel={trK("Verbindung wechseln")} hitSlop={12} onPress={() => router.push('/verbindungen')}>
              <Text style={{ color: t.accentText, fontSize: 17 }}>{trK("Wechseln")}</Text>
            </Pressable>
          ),
        }}
      />
      <Stack.Screen name="[id]" options={{ title: '' }} />
    </Stack>
  );
}
