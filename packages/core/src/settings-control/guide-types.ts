/** Shapes shared by the setup guides (guides.ts) and the cloud guide (guide-cloud.ts). */
import type { AppSettings } from '../store/app-settings.js';
import type { AgentKind, AgentStatus } from '../types/thread.js';

export const CLOUD_PREVIEW_DOC = 'docs/cloud-preview.md';

export type StepStatus = 'done' | 'todo' | 'unavailable';
export type StepCheck = { status: StepStatus; detail: string };

export type GuideAction =
  /** Propose with set_setting; the person's answer on the card applies it. */
  | { kind: 'setting'; changes: Array<{ key: string; value: string | number | boolean }> }
  /** The person does it: on a pane or approval sheet (secrets, sign-ins, approvals), or in their own terminal. */
  | { kind: 'person'; link: string; command?: string };

export type GuideStep = {
  id: string;
  title: string;
  how: string;
  action: GuideAction;
  optional?: boolean;
  check: (ctx: GuideContext) => StepCheck | Promise<StepCheck>;
};

export type SetupGuide = {
  id: string;
  title: string;
  summary: string;
  /** The product doc the steps come from, when there is one. */
  source?: string;
  steps: GuideStep[];
};

/** Non-secret connector state the desktop writes on every change (connector-host.ts). */
export type ConnectorStatusSnapshot = {
  at: string;
  state: 'off' | 'starting' | 'listening' | 'error';
  mcpUrl: string | null;
  edge: { state: string; url: string | null };
};

/** A model key the cloud can use: never its value, only where it is and that it is usable. */
export type CloudModelCredential = { key: string; where: 'connector' | 'vault' };

export type CloudSnapshot = {
  configured: boolean;
  deployed: boolean;
  approved: boolean;
  locked: boolean;
  /** Eligible, active, cloud-only model keys (Anthropic / OpenAI) the host can use now. */
  modelKeys: CloudModelCredential[];
  /** Model keys at a Sprites Connector the host does not know yet (`needsDeploy`): not ready. */
  pendingConnectors: string[];
  workspaces: number;
};

/** What checks read. Injected so tests need no Fly stack, desktop, or network. */
export type GuideContext = {
  settings: () => AppSettings;
  cloud: () => CloudSnapshot | null;
  connector: () => ConnectorStatusSnapshot | null;
  /** Approved assistant sign-ins: client name and the resource (address) each grant is for. Never tokens. */
  connectorGrants: () => Array<{ clientName: string; resource: string }>;
  agent: (kind: AgentKind) => Promise<Pick<AgentStatus, 'installed' | 'authenticated' | 'reason'>>;
  /** True when the URL answers HTTP at all (any status). */
  reachable: (url: string) => Promise<boolean>;
};

export const done = (detail: string): StepCheck => ({ status: 'done', detail });
export const todo = (detail: string): StepCheck => ({ status: 'todo', detail });
