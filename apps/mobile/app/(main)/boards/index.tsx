import { trK } from '../../../src/locale';
import type { Board } from '@kaba/shared/native';
import { useQuery } from '@tanstack/react-query';
import { router } from 'expo-router';
import { FlatList, RefreshControl, Text, View } from 'react-native';
import { useActive } from '../../../src/state/connections';
import { Notice, Row } from '../../../src/ui/kit';
import { useTheme } from '../../../src/ui/theme';

type ListBoard = Board & { brand?: { accent?: string | null } | null };

export default function BoardList() {
  const { api, connection } = useActive();
  const t = useTheme(connection.accent);
  const q = useQuery({ queryKey: ['boards'], queryFn: () => api.get<ListBoard[]>('/api/boards') });
  const boards = [...(q.data ?? [])].sort((a, b) => Number(!!b.favorite) - Number(!!a.favorite));
  return (
    <FlatList
      contentInsetAdjustmentBehavior="automatic"
      style={{ backgroundColor: t.bg }}
      contentContainerStyle={{ padding: 16, gap: 0 }}
      data={boards}
      keyExtractor={(b) => b.id}
      refreshControl={<RefreshControl refreshing={q.isRefetching} onRefresh={() => void q.refetch()} tintColor={t.inkSoft} />}
      ListHeaderComponent={
        q.error ? (
          <View style={{ marginBottom: 16 }}>
            <Notice t={t} kind="error">
              {(q.error as Error).message}
            </Notice>
          </View>
        ) : undefined
      }
      ListEmptyComponent={
        q.isLoading ? undefined : (
          <Text style={{ color: t.inkSoft, fontSize: 16, textAlign: 'center', marginTop: 40 }}>
            {trK("Noch keine Boards. Neue Boards legst du derzeit in der Weboberfläche an.")}
          </Text>
        )
      }
      renderItem={({ item, index }) => (
        <View
          style={{
            backgroundColor: t.panel,
            borderTopLeftRadius: index === 0 ? 12 : 0,
            borderTopRightRadius: index === 0 ? 12 : 0,
            borderBottomLeftRadius: index === boards.length - 1 ? 12 : 0,
            borderBottomRightRadius: index === boards.length - 1 ? 12 : 0,
            overflow: 'hidden',
          }}
        >
          <Row
            t={t}
            title={item.title}
            subtitle={[item.favorite ? trK("★ Favorit") : null, item.teamName].filter(Boolean).join(' · ') || null}
            last={index === boards.length - 1}
            onPress={() => router.push({ pathname: '/boards/[id]', params: { id: item.id, title: item.title } })}
            right={<View style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: item.brand?.accent ?? t.line }} />}
          />
        </View>
      )}
    />
  );
}
