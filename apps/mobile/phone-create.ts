import type { CreateSelection } from './chat-ui';

/**
 * The project create command the phone sends the Mac: its source or Cowboy.
 * A cloud workspace is made without the Mac (phone-cloud-new.ts).
 */
export function projectCreateCommand(
  repoPath: string,
  body: { selection: CreateSelection; cowboy: boolean },
  shared: Record<string, unknown>,
): Record<string, unknown> {
  const selection = body.cowboy ? { kind: 'default' as const } : body.selection;
  return {
    op: 'create',
    where: 'project',
    repoPath,
    ...(body.cowboy ? { cowboy: true } : {}),
    ...(selection.kind === 'default'
      ? { sourceType: 'branch', sourceRef: 'default' }
      : { sourceType: selection.kind, sourceRef: selection.ref, title: selection.title }),
    ...shared,
  };
}
