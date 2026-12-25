import { trK } from '../../../src/locale';
import { formatDue, type BoardSnapshot, type CardSummary, type Column } from '@kaba/shared/native';
import { useQuery } from '@tanstack/react-query';
import { Stack, useLocalSearchParams } from 'expo-router';
import { useMemo, useRef, useState } from 'react';
import { FlatList, Pressable, RefreshControl, ScrollView, Text, useWindowDimensions, View } from 'react-native';
import { useActive } from '../../../src/state/connections';
import { Notice } from '../../../src/ui/kit';
import { LABEL_HEX, useTheme, type Theme } from '../../../src/ui/theme';

const byPos = (a: { position: string }, b: { position: string }) => (a.position < b.position ? -1 : a.position > b.position ? 1 : 0);

/**
 * Board (erste Fassung, nur lesen): Spalten nebeneinander, die nächste Spalte schaut an der Kante
 * hervor; oben eine Spaltenleiste zum direkten Springen. Ziehen und Verschieben folgen im Prototyp.
 */
export default function BoardScreen() {
  const { id, title } = useLocalSearchParams<{ id: string; title?: string }>();
  const { api, connection } = useActive();
  const q = useQuery({ queryKey: ['board', id], queryFn: () => api.get<BoardSnapshot>(`/api/boards/${id}`) });
  const t = useTheme(q.data?.branding?.accent ?? connection.accent);
  const { width } = useWindowDimensions();
  const colWidth = Math.min(width - 48, 420);
  const list = useRef<FlatList<Column>>(null);
  const [current, setCurrent] = useState(0);

  const columns = useMemo(() => [...(q.data?.columns ?? [])].sort(byPos), [q.data]);
  const cardsByColumn = useMemo(() => {
    const m = new Map<string, CardSummary[]>();
    for (const c of q.data?.cards ?? []) {
      if (c.archivedAt) continue;
      const arr = m.get(c.columnId) ?? [];
      arr.push(c);
      m.set(c.columnId, arr);
    }
    for (const arr of m.values()) arr.sort(byPos);
    return m;
  }, [q.data]);
  const labels = useMemo(() => new Map((q.data?.labels ?? []).map((l) => [l.id, l])), [q.data]);

  return (
    <View style={{ flex: 1, backgroundColor: t.bg }}>
      <Stack.Screen options={{ title: q.data?.board.title ?? title ?? 'Board' }} />
      {q.error && (
        <View style={{ padding: 16 }}>
          <Notice t={t} kind="error">
            {(q.error as Error).message}
          </Notice>
        </View>
      )}
      {columns.length > 1 && (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }} contentContainerStyle={{ paddingHorizontal: 16, paddingVertical: 10, gap: 8 }}>
          {columns.map((c, i) => (
            <Pressable
              key={c.id}
              accessibilityRole="tab"
              accessibilityState={{ selected: i === current }}
              onPress={() => list.current?.scrollToIndex({ index: i, animated: true })}
              style={{ paddingHorizontal: 14, minHeight: 36, justifyContent: 'center', borderRadius: 18, backgroundColor: i === current ? t.accent : t.panel }}
            >
              <Text style={{ color: i === current ? t.onAccent : t.ink, fontSize: 15, fontWeight: '500' }}>
                {c.title} · {cardsByColumn.get(c.id)?.length ?? 0}
              </Text>
            </Pressable>
          ))}
        </ScrollView>
      )}
      <FlatList
        ref={list}
        horizontal
        data={columns}
        keyExtractor={(c) => c.id}
        showsHorizontalScrollIndicator={false}
        snapToInterval={colWidth + 12}
        decelerationRate="fast"
        contentContainerStyle={{ paddingHorizontal: 16, gap: 12, paddingBottom: 16 }}
        getItemLayout={(_, index) => ({ length: colWidth + 12, offset: 16 + index * (colWidth + 12), index })}
        onMomentumScrollEnd={(e) => setCurrent(Math.round(e.nativeEvent.contentOffset.x / (colWidth + 12)))}
        renderItem={({ item: col }) => (
          <View style={{ width: colWidth, flex: 1, borderRadius: 14, backgroundColor: t.dark ? '#141416' : '#e9ebef', overflow: 'hidden' }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 14, paddingVertical: 12, gap: 8 }}>
              <Text accessibilityRole="header" style={{ color: t.ink, fontSize: 17, fontWeight: '600', flex: 1 }} numberOfLines={1}>
                {col.title}
              </Text>
              <Text style={{ color: t.inkSoft, fontSize: 15 }}>{cardsByColumn.get(col.id)?.length ?? 0}</Text>
            </View>
            <FlatList
              data={cardsByColumn.get(col.id) ?? []}
              keyExtractor={(c) => c.id}
              contentContainerStyle={{ paddingHorizontal: 10, paddingBottom: 12, gap: 8 }}
              refreshControl={<RefreshControl refreshing={q.isRefetching} onRefresh={() => void q.refetch()} tintColor={t.inkSoft} />}
              ListEmptyComponent={<Text style={{ color: t.inkSoft, textAlign: 'center', paddingVertical: 24 }}>{trK("Keine Karten")}</Text>}
              renderItem={({ item }) => <CardTile t={t} card={item} labelColors={item.labelIds.map((l) => labels.get(l)).filter((l) => !!l).map((l) => LABEL_HEX[l!.color] ?? t.inkSoft)} />}
            />
          </View>
        )}
      />
    </View>
  );
}

function CardTile({ t, card, labelColors }: { t: Theme; card: CardSummary; labelColors: string[] }) {
  const due = card.dueAt ? formatDue(card.dueAt, card.dueHasTime) : null;
  const meta = [due && trK("Fällig {0}", due), card.checklistTotal ? `☑ ${card.checklistDone}/${card.checklistTotal}` : null, card.commentCount ? `💬 ${card.commentCount}` : null].filter(Boolean).join('   ');
  return (
    <View
      accessible
      accessibilityLabel={[card.title, card.completedAt ? trK('erledigt') : null, due ? trK("fällig {0}", due) : null].filter(Boolean).join(', ')}
      style={{ backgroundColor: t.panel, borderRadius: 10, padding: 12, gap: 8, shadowColor: '#000', shadowOpacity: t.dark ? 0 : 0.06, shadowRadius: 3, shadowOffset: { width: 0, height: 1 }, elevation: 1 }}
    >
      {labelColors.length > 0 && (
        <View style={{ flexDirection: 'row', gap: 4, flexWrap: 'wrap' }}>
          {labelColors.map((c, i) => (
            <View key={i} style={{ width: 28, height: 6, borderRadius: 3, backgroundColor: c }} />
          ))}
        </View>
      )}
      <Text style={{ color: t.ink, fontSize: 16, lineHeight: 21, textDecorationLine: card.completedAt ? 'line-through' : 'none' }}>{card.title}</Text>
      {!!meta && <Text style={{ color: t.inkSoft, fontSize: 13 }}>{meta}</Text>}
    </View>
  );
}
