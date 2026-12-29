import { useEffect, useState, type ReactNode } from 'react';
import { AccessibilityInfo, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import Svg, { Path } from 'react-native-svg';
import { CLOUD_GLYPHS, CLOUD_KEPT_DASH, CLOUD_PATH, type CloudGlyph } from '../../packages/core/src/cloud/cloud-glyphs';
import { phonePanelHeights } from './phone-cloud-lines';
import { palette, styles } from './styles';

/** One icon; `body` holds what can be done about it, under its sentence. */
export type PhoneCloudBadge = { key: string; icon: CloudGlyph; label: string; needsYou?: boolean; text?: string; body?: ReactNode };

function Glyph({ icon, color }: { icon: CloudGlyph; color: string }) {
  const line = { stroke: color, strokeWidth: 1.4, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, fill: 'none' };
  return (
    <Svg width={22} height={22} viewBox="0 0 16 16">
      <Path d={CLOUD_PATH} {...line} fill={icon === 'cloud' ? color : 'none'} strokeDasharray={icon === 'kept' ? CLOUD_KEPT_DASH : undefined} />
      {CLOUD_GLYPHS[icon] ? <Path d={CLOUD_GLYPHS[icon]} {...line} /> : null}
    </Svg>
  );
}

/**
 * The cloud's states by the composer of a cloud chat: a tap opens one above the
 * row, and another tap closes it. One that needs the person is colored and dotted.
 */
export function PhoneCloudIcons({ badges }: { badges: PhoneCloudBadge[] }) {
  const [open, setOpen] = useState<string | null>(null);
  const said = badges.map((b) => b.label).join('. ');
  const { panel } = phonePanelHeights(useWindowDimensions().height);
  // An icon that appears says nothing by itself to a screen reader.
  useEffect(() => {
    if (said) AccessibilityInfo.announceForAccessibility(said);
  }, [said]);
  if (badges.length === 0) return null;
  return (
    <View>
      {/* Closed ones stay mounted: a button that is busy, or has sent, must not be lost to closing. */}
      {badges.map((b) => (
        <View key={b.key} style={open === b.key ? local.panel : local.closed}>
          <ScrollView style={{ maxHeight: panel, flexGrow: 0 }} contentContainerStyle={local.body} nestedScrollEnabled keyboardShouldPersistTaps="handled">
            {b.text ? <Text style={styles.hint}>{b.text}</Text> : null}
            {b.body}
          </ScrollView>
        </View>
      ))}
      <View style={local.row}>
        {badges.map((b) => (
          <Pressable
            key={b.key}
            accessibilityRole="button"
            accessibilityLabel={b.needsYou ? `${b.label}, needs you` : b.label}
            accessibilityState={{ expanded: open === b.key }}
            hitSlop={10}
            onPress={() => setOpen(open === b.key ? null : b.key)}
          >
            <Glyph icon={b.icon} color={b.needsYou ? palette.warn : open === b.key ? palette.text : palette.muted} />
            {b.needsYou ? <View style={local.dot} /> : null}
          </Pressable>
        ))}
      </View>
    </View>
  );
}

const local = StyleSheet.create({
  row: { flexDirection: 'row', justifyContent: 'flex-end', gap: 16, paddingHorizontal: 6, paddingBottom: 6 },
  panel: { borderWidth: 1, borderColor: palette.border, borderRadius: 10, marginBottom: 8 },
  body: { padding: 10, gap: 8 },
  closed: { display: 'none' },
  dot: { position: 'absolute', top: 0, right: -2, width: 7, height: 7, borderRadius: 4, backgroundColor: palette.warn },
});
