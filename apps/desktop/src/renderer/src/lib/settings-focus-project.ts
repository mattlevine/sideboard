import type { Thread } from '@sideboard-ai/core';
import { isProjectPath } from '../components/project-settings-scope';
import type { AppView } from './app-view';
import { isOrchestratorThread } from './global-workspace';

/**
 * The project ⌘, opens Settings on: the open chat's project. Home, the other
 * boards, and Global/orchestration chats have no project, so Settings opens on
 * the global page.
 */
export function settingsFocusProject(
  view: AppView,
  chat: Pick<Thread, 'repoPath' | 'sourceType'> | null | undefined,
): string | null {
  if (view !== 'thread' || !chat || isOrchestratorThread(chat)) return null;
  return isProjectPath(chat.repoPath) ? chat.repoPath : null;
}
