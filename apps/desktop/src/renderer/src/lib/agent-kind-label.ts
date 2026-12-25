// Core owns agent display names; this is the renderer's import point.
export {
  ACP_HARNESS_LABELS,
  AGENT_KIND_LABELS,
  agentKindLabel,
  isAcpHarnessId as isAcpHarness,
  isRetiredAcpHarnessId as isRetiredAcpHarness,
  retiredDefaultNotice,
} from '@sideboard/agent-label';
