import { createContext, useContext, useRef, useState, type ReactNode } from 'react';
import { Platform, ScrollView, StyleSheet, Text, View, type ColorValue, type StyleProp, type ViewStyle } from 'react-native';
import { type ASTNode, type RenderRules } from 'react-native-markdown-display';
import { phoneListMarker, phoneListParent } from './markdown-list-marker';
import { tableColumnWidths, tableHidesRight } from './markdown-table';

const TableWidths = createContext<number[] | null>(null);

function TableCell({
  index,
  style,
  children,
}: {
  index: number;
  style: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const widths = useContext(TableWidths);
  const width = widths?.[index];
  return (
    <View
      style={[
        style,
        width != null
          ? { width, minWidth: width, maxWidth: width, flexGrow: 0, flexShrink: 0 }
          : { flexGrow: 0, flexShrink: 0 },
      ]}
    >
      {children}
    </View>
  );
}

const FADE_STEPS = [0.2, 0.45, 0.7, 0.9];

/**
 * A wide table scrolls sideways. The indicator and a right-edge fade show that
 * columns are hidden. The table takes the touch, so holding or swiping a cell
 * scrolls it instead of opening the bubble's select-text view.
 */
function TableScroll({ style, fade, children }: { style: StyleProp<ViewStyle>; fade?: ColorValue; children: ReactNode }) {
  const scroll = useRef<ScrollView>(null);
  const size = useRef({ viewport: 0, content: 0, x: 0 });
  const [hidden, setHidden] = useState(false);
  const update = (patch: Partial<typeof size.current>) => {
    const before = size.current;
    const next = { ...before, ...patch };
    size.current = next;
    // First time the table is wider than the bubble: flash the indicator once.
    if (!tableHidesRight(before.viewport, before.content, 0) && tableHidesRight(next.viewport, next.content, 0)) {
      scroll.current?.flashScrollIndicators();
    }
    setHidden(tableHidesRight(next.viewport, next.content, next.x));
  };
  return (
    <View style={style} onStartShouldSetResponder={() => true}>
      <ScrollView
        ref={scroll}
        horizontal
        nestedScrollEnabled
        showsHorizontalScrollIndicator
        scrollEventThrottle={32}
        onLayout={(event) => update({ viewport: event.nativeEvent.layout.width })}
        onContentSizeChange={(width) => update({ content: width })}
        onScroll={(event) => update({ x: event.nativeEvent.contentOffset.x })}
      >
        {children}
      </ScrollView>
      {hidden && fade ? (
        <View pointerEvents="none" style={{ position: 'absolute', top: 0, bottom: 0, right: 0, flexDirection: 'row' }}>
          {FADE_STEPS.map((opacity) => (
            <View key={opacity} style={{ width: 6, backgroundColor: fade, opacity }} />
          ))}
        </View>
      ) : null}
    </View>
  );
}

function listIcon(node: ASTNode, parent: ASTNode[]): string {
  const bullet = Platform.OS === 'android' ? '\u2022' : '\u00B7';
  return phoneListMarker(node, phoneListParent(parent), bullet);
}

/** Task rows, and table cells that share a column width. */
export function markdownBlockRules(): RenderRules {
  return {
    list_item: (node, children, parent, styles, inheritedStyles = {}) => {
      const ordered = phoneListParent(parent)?.type === 'ordered_list';
      const iconStyle = ordered ? styles.ordered_list_icon : styles.bullet_list_icon;
      const contentStyle = ordered
        ? styles._VIEW_SAFE_ordered_list_content
        : styles._VIEW_SAFE_bullet_list_content;
      return (
        <View key={node.key} style={styles._VIEW_SAFE_list_item}>
          <Text style={[inheritedStyles, iconStyle]} accessible={false}>
            {listIcon(node, parent)}
          </Text>
          <View style={contentStyle}>{children}</View>
        </View>
      );
    },
    table: (node, children, _parent, styles) => (
      <TableWidths.Provider key={node.key} value={tableColumnWidths(node)}>
        <TableScroll style={styles.table_scroll} fade={StyleSheet.flatten(styles.table_fade)?.backgroundColor as ColorValue | undefined}>
          <View style={[styles._VIEW_SAFE_table, { alignSelf: 'flex-start' }]}>{children}</View>
        </TableScroll>
      </TableWidths.Provider>
    ),
    th: (node, children, _parent, styles) => (
      <TableCell key={node.key} index={node.index} style={styles._VIEW_SAFE_th}>
        {children}
      </TableCell>
    ),
    td: (node, children, _parent, styles) => (
      <TableCell key={node.key} index={node.index} style={styles._VIEW_SAFE_td}>
        {children}
      </TableCell>
    ),
  };
}
