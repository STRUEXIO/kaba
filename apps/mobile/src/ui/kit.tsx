import * as Haptics from 'expo-haptics';
import type { ReactNode, Ref } from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet, Text, TextInput, View, type TextInputInstance, type TextInputProps, type ViewStyle } from 'react-native';
import type { Theme } from './theme';

/** Plattformtypische Schaltfläche: iOS mit Abdunkeln, Android mit Ripple; leichtes haptisches Signal */
export function Button({
  t,
  title,
  onPress,
  kind = 'primary',
  busy,
  disabled,
  style,
}: {
  t: Theme;
  title: string;
  onPress: () => void;
  kind?: 'primary' | 'secondary' | 'plain' | 'danger';
  busy?: boolean;
  disabled?: boolean;
  style?: ViewStyle;
}) {
  const bg = kind === 'primary' ? t.accent : kind === 'secondary' ? (t.dark ? '#2c2c2e' : '#e9ebef') : 'transparent';
  const fg = kind === 'primary' ? t.onAccent : kind === 'danger' ? t.danger : kind === 'plain' ? t.accentText : t.ink;
  const off = disabled || busy;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: !!off, busy: !!busy }}
      disabled={off}
      android_ripple={{ color: 'rgba(127,127,127,0.25)' }}
      onPress={() => {
        void Haptics.selectionAsync().catch(() => undefined);
        onPress();
      }}
      style={({ pressed }) => [s.btn, { backgroundColor: bg, opacity: off ? 0.5 : pressed && Platform.OS === 'ios' ? 0.7 : 1 }, style]}
    >
      {busy ? <ActivityIndicator color={fg} /> : <Text style={[s.btnText, { color: fg }]}>{title}</Text>}
    </Pressable>
  );
}

export function Field({ t, label, ref, ...rest }: TextInputProps & { t: Theme; label: string; ref?: Ref<TextInputInstance> }) {
  return (
    <View style={{ gap: 6 }}>
      <Text style={[s.label, { color: t.inkSoft }]}>{label}</Text>
      <TextInput
        ref={ref}
        placeholderTextColor={t.inkSoft}
        {...rest}
        accessibilityLabel={label}
        style={[s.input, { color: t.ink, backgroundColor: t.panel, borderColor: t.line }, rest.style]}
      />
    </View>
  );
}

export function Notice({ t, kind = 'info', children }: { t: Theme; kind?: 'info' | 'error' | 'warn'; children: ReactNode }) {
  const color = kind === 'error' ? t.danger : kind === 'warn' ? (t.dark ? '#ffd43b' : '#8a5a00') : t.inkSoft;
  return (
    <View accessibilityRole={kind === 'error' ? 'alert' : undefined} style={[s.notice, { borderColor: kind === 'info' ? t.line : color, backgroundColor: t.panel }]}>
      <Text style={{ color: kind === 'info' ? t.ink : color, fontSize: 15, lineHeight: 21 }}>{children}</Text>
    </View>
  );
}

/** Gruppierte Liste wie in den iOS-Einstellungen bzw. Material-Liste */
export function Group({ t, title, children, footer }: { t: Theme; title?: string; children: ReactNode; footer?: string }) {
  return (
    <View style={{ gap: 6 }}>
      {title && <Text style={[s.groupTitle, { color: t.inkSoft }]}>{title}</Text>}
      <View style={[s.group, { backgroundColor: t.panel, borderColor: t.line }]}>{children}</View>
      {footer && <Text style={{ color: t.inkSoft, fontSize: 13, paddingHorizontal: 16 }}>{footer}</Text>}
    </View>
  );
}

export function Row({
  t,
  title,
  subtitle,
  right,
  onPress,
  danger,
  last,
  accessibilityHint,
}: {
  t: Theme;
  title: string;
  subtitle?: string | null;
  right?: ReactNode;
  onPress?: () => void;
  danger?: boolean;
  last?: boolean;
  accessibilityHint?: string;
}) {
  return (
    <Pressable
      accessibilityRole={onPress ? 'button' : undefined}
      accessibilityHint={accessibilityHint}
      disabled={!onPress}
      onPress={onPress}
      android_ripple={{ color: 'rgba(127,127,127,0.2)' }}
      style={({ pressed }) => [s.row, !last && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: t.line }, pressed && Platform.OS === 'ios' && { backgroundColor: t.dark ? '#2c2c2e' : '#e5e5ea' }]}
    >
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={{ color: danger ? t.danger : t.ink, fontSize: 17 }} numberOfLines={2}>
          {title}
        </Text>
        {!!subtitle && (
          <Text style={{ color: t.inkSoft, fontSize: 14 }} numberOfLines={2}>
            {subtitle}
          </Text>
        )}
      </View>
      {right}
    </Pressable>
  );
}

const s = StyleSheet.create({
  btn: { minHeight: 50, borderRadius: 12, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 16, overflow: 'hidden' },
  btnText: { fontSize: 17, fontWeight: '600' },
  label: { fontSize: 14, fontWeight: '500' },
  input: { minHeight: 50, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 14, fontSize: 17 },
  notice: { borderRadius: 12, borderWidth: 1, padding: 14 },
  groupTitle: { fontSize: 13, textTransform: 'uppercase', letterSpacing: 0.4, paddingHorizontal: 16 },
  group: { borderRadius: 12, overflow: 'hidden', borderWidth: Platform.OS === 'android' ? StyleSheet.hairlineWidth : 0 },
  row: { minHeight: 52, paddingHorizontal: 16, paddingVertical: 12, flexDirection: 'row', alignItems: 'center', gap: 12 },
});
