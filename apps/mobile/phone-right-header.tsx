import { Linking, Pressable, StyleSheet, Text, View } from 'react-native';
import { palette } from './styles';

/** Desktop right-sidebar header: branch, git counts, PR, and the primary action. */
export type PhoneRightHeader = {
  branch: string;
  additions: number;
  deletions: number;
  unpushed: number;
  dirty: boolean;
  ready: boolean;
  title?: string;
  prUrl?: string;
  prNumber?: string;
  prStatus?: string;
  action?: string;
  actionLabel?: string;
};

/** Pull request, Commit, and Archive — the desktop right-sidebar top row. */
export function PhoneRightTop({
  header,
  onAction,
  onArchive,
}: {
  header: PhoneRightHeader;
  onAction: () => void;
  onArchive: () => void;
}) {
  const showPr = Boolean(header.prNumber || header.prStatus || header.prUrl);
  return (
    <View style={styles.top}>
      <View style={styles.topRow}>
        {showPr ? (
          <PrChip number={header.prNumber} status={header.prStatus} url={header.prUrl} />
        ) : null}
        <View style={styles.topGap} />
        {header.actionLabel ? (
          <Pressable onPress={onAction} style={styles.action} accessibilityRole="button">
            <Text style={styles.actionText}>{header.actionLabel}</Text>
          </Pressable>
        ) : null}
        <Pressable onPress={onArchive} style={styles.archive} accessibilityRole="button" accessibilityLabel="Archive">
          <Text style={styles.archiveText}>Archive</Text>
        </Pressable>
      </View>
    </View>
  );
}

/** Desktop PR pill: #N | status | ↗. Status color matches the right sidebar. */
function PrChip({ number, status, url }: { number?: string; status?: string; url?: string }) {
  const tone = prTone(status ?? '');
  const open = () => {
    if (url) void Linking.openURL(url);
  };
  return (
    <View style={[styles.pr, { borderColor: tone.border, borderStyle: tone.dashed ? 'dashed' : 'solid' }]}>
      <Pressable
        onPress={open}
        disabled={!url}
        style={styles.prMain}
        accessibilityRole="button"
        accessibilityLabel={
          number ? `Pull request ${number}${status ? `, ${status}` : ''}` : 'Pull request'
        }
      >
        <Text style={[styles.prNum, { color: tone.color }]}>{number ? `#${number}` : 'PR'}</Text>
      </Pressable>
      {status ? (
        <>
          <View style={[styles.prRule, { backgroundColor: tone.color }]} />
          <Pressable onPress={open} disabled={!url} style={styles.prStatusBtn}>
            <Text style={[styles.prStatus, { color: tone.color }]} numberOfLines={1}>
              {status}
            </Text>
          </Pressable>
        </>
      ) : null}
      {url ? (
        <>
          <View style={[styles.prRule, { backgroundColor: tone.color }]} />
          <Pressable
            onPress={open}
            style={styles.prExt}
            accessibilityRole="button"
            accessibilityLabel="Open on GitHub"
          >
            <Text style={[styles.prExtText, { color: tone.color }]}>↗</Text>
          </Pressable>
        </>
      ) : null}
    </View>
  );
}

function prTone(status: string): { border: string; color: string; dashed: boolean } {
  if (status === 'Merged') return { border: 'rgba(210, 168, 255, 0.55)', color: '#e8d4ff', dashed: false };
  if (status === 'Closed') return { border: 'rgba(154, 160, 166, 0.5)', color: '#b0b5ba', dashed: false };
  if (status === 'Queued') return { border: 'rgba(111, 219, 212, 0.55)', color: '#9ee8e2', dashed: false };
  if (status === 'Approved') return { border: 'rgba(111, 207, 151, 0.55)', color: '#8fd9a8', dashed: false };
  if (status === 'Needs approval') return { border: 'rgba(226, 179, 64, 0.55)', color: '#f0c14d', dashed: false };
  if (status === 'Changes requested' || status === 'Merge conflicts' || status === 'Checks failing') {
    return { border: 'rgba(255, 123, 114, 0.55)', color: '#ffa198', dashed: false };
  }
  return { border: 'rgba(117, 190, 255, 0.55)', color: '#9cdcfe', dashed: status === 'Draft' };
}

const styles = StyleSheet.create({
  top: {
    borderBottomWidth: 1,
    borderBottomColor: palette.border,
    backgroundColor: palette.elevated,
  },
  topRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 10, paddingVertical: 6 },
  topGap: { flex: 1, minWidth: 8 },
  pr: {
    flexDirection: 'row',
    alignItems: 'stretch',
    height: 28,
    borderWidth: 1,
    borderRadius: 6,
    overflow: 'hidden',
    flexShrink: 0,
    backgroundColor: 'transparent',
  },
  prMain: { justifyContent: 'center', paddingLeft: 10, paddingRight: 8 },
  prNum: { fontSize: 12, fontWeight: '700' },
  prRule: { width: 1, opacity: 0.45 },
  prStatusBtn: { justifyContent: 'center', paddingHorizontal: 8, flexShrink: 1 },
  prStatus: { fontSize: 12, fontWeight: '500' },
  prExt: { justifyContent: 'center', paddingHorizontal: 8 },
  prExtText: { fontSize: 13, fontWeight: '600' },
  action: {
    borderWidth: 1,
    borderColor: palette.accent,
    backgroundColor: palette.accentDim,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  actionText: { color: palette.text, fontSize: 12, fontWeight: '600' },
  archive: {
    flexShrink: 0,
    borderWidth: 1,
    borderColor: palette.border,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  archiveText: { color: palette.text, fontSize: 12, fontWeight: '600' },
});
