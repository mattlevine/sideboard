import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { CLOUD_HARNESSES, SHIPPED_HARNESSES } from '../../packages/core/src/cloud/harnesses';
import { AgentKindIcon } from './agent-icons';
import type { ComposerOptions, CreateSelection } from './chat-ui';
import { phoneAwayAgent } from './phone-create-away';
import { palette } from './styles';

/** The parts of the create sheet that differ with the Mac off (phone-create-away.ts). */

export const AWAY_ORCHESTRATION_TEXT =
  'Your Mac is off. This chat can plan and search the web. It can’t open workspaces or reach your other chats.';

/** The branch a new workspace starts from: the Mac's PR, branch and issue lists are not here. */
export function PhoneAwayBranch({ selection, cowboy, onSelect }: { selection: CreateSelection; cowboy: boolean; onSelect: (next: CreateSelection) => void }) {
  const branch = !cowboy && selection.kind === 'branch' ? selection.ref : '';
  return (
    <View style={local.block}>
      <Text style={local.label}>Branch</Text>
      <TextInput
        style={local.input}
        value={branch}
        onChangeText={(ref) => onSelect(ref.trim() ? { kind: 'branch', ref, title: ref.trim() } : { kind: 'default' })}
        placeholder="Default branch"
        placeholderTextColor={palette.muted}
        autoCapitalize="none"
        autoCorrect={false}
      />
      <Text style={local.hint}>Your Mac is off. This starts from the branch on GitHub, and your Mac gets its copy when it is back.</Text>
      {cowboy ? <Text style={local.hint}>Cowboy needs your Mac, so this makes a new workspace.</Text> : null}
      {selection.kind === 'pr' || selection.kind === 'ticket' ? <Text style={local.hint}>PRs and issues need your Mac, so this starts from the default branch.</Text> : null}
    </View>
  );
}

/** The agents that run without the Mac, as chips: one is always picked. */
export function PhoneAwayAgents({ options, onChange }: { options: ComposerOptions; onChange: (next: ComposerOptions) => void }) {
  const picked = phoneAwayAgent(options.agent);
  return (
    <>
      {[...SHIPPED_HARNESSES].map((id) => (
        <Pressable
          key={id}
          accessibilityRole="button"
          accessibilityState={{ selected: id === picked }}
          style={[local.chip, id === picked && local.chipOn]}
          onPress={() => onChange({ ...options, agent: id as ComposerOptions['agent'], model: null })}
        >
          <AgentKindIcon agent={id as ComposerOptions['agent']} />
          <Text style={local.chipText}>{CLOUD_HARNESSES[id].label}</Text>
        </Pressable>
      ))}
    </>
  );
}

const local = StyleSheet.create({
  block: { paddingHorizontal: 16, paddingTop: 8, gap: 8, flex: 1, minHeight: 0 },
  label: { color: palette.muted, fontSize: 12, fontWeight: '600' },
  input: { borderWidth: 1, borderColor: palette.border, borderRadius: 10, color: palette.text, fontSize: 15, paddingHorizontal: 10, paddingVertical: 8 },
  hint: { color: palette.muted, fontSize: 12, lineHeight: 16 },
  chip: { flexShrink: 0, flexDirection: 'row', alignItems: 'center', gap: 6, borderWidth: 1, borderColor: palette.border, borderRadius: 999, paddingHorizontal: 10, paddingVertical: 5, backgroundColor: palette.bg },
  chipOn: { borderColor: palette.accent, backgroundColor: palette.accentSoft },
  chipText: { color: palette.secondary, fontSize: 12, fontWeight: '600' },
});
