import type { Thread, Workspace } from '@sideboard-ai/core';
import { samePath } from '../components/project-settings-scope';
import type { AppView } from './app-view';
import { isOrchestratorThread } from './global-workspace';

/**
 * The project ⌘, opens Settings on: the registered project the open chat belongs
 * to (core `listWorkspaces`). Home, the other boards, Global/orchestration chats,
 * and chats whose project was removed (an archived chat opened from History)
 * open the global page. The sidebar has no persistent project-row selection, so
 * this keys off the open chat.
 */
export function settingsFocusProject(
  view: AppView,
  chat: Pick<Thread, 'repoPath' | 'sourceType'> | null | undefined,
  projects: ReadonlyArray<Pick<Workspace, 'path'>>,
): string | null {
  if (view !== 'thread' || !chat?.repoPath || isOrchestratorThread(chat)) return null;
  return projects.find((p) => samePath(p.path, chat.repoPath))?.path ?? null;
}
