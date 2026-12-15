import type { CreateSelection } from './chat-ui';

/**
 * The project create command the phone sends the Mac: its source, Cowboy, or
 * Where: Cloud (docs/system/self-hosted-cloud.md §9.4). Cowboy and Cloud do
 * not combine; the Mac refuses the pair.
 */
export function projectCreateCommand(
  repoPath: string,
  body: { selection: CreateSelection; cowboy: boolean; cloud?: boolean },
  shared: Record<string, unknown>,
): Record<string, unknown> {
  const selection = body.cowboy ? { kind: 'default' as const } : body.selection;
  return {
    op: 'create',
    where: 'project',
    repoPath,
    ...(body.cowboy ? { cowboy: true } : {}),
    ...(body.cloud && !body.cowboy ? { host: 'cloud' } : {}),
    ...(selection.kind === 'default'
      ? { sourceType: 'branch', sourceRef: 'default' }
      : { sourceType: selection.kind, sourceRef: selection.ref, title: selection.title }),
    ...shared,
  };
}
