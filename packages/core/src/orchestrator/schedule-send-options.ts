/** The composer choices an automation applies to a chat it continues. */
import type { ScheduledTask } from '../store/schedules.js';
import type { ThreadOptionsPatch } from '../types/thread.js';

/**
 * Drop agent and model after a mid-chat provider switch is refused.
 * Model ids are agent-specific; Auto (`null`) would still reset the chat.
 */
export function scheduleOptionsAfterRefusedAgentSwitch(
  options: ThreadOptionsPatch,
): ThreadOptionsPatch {
  const { agent: _agent, model: _model, ...rest } = options;
  return rest;
}

/** Composer choices to apply on an existing chat. Omitted fields stay as they are. */
export function scheduleSendOptions(schedule: ScheduledTask): ThreadOptionsPatch | undefined {
  const patch: ThreadOptionsPatch = {};
  if (schedule.agent) {
    patch.agent = schedule.agent;
    // Null model is Auto, and only when the composer saved an agent.
    patch.model = schedule.model;
  } else if (schedule.model) {
    patch.model = schedule.model;
  }
  if (schedule.effort) patch.effort = schedule.effort;
  if (schedule.fast != null) patch.fast = schedule.fast;
  if (schedule.planMode != null) patch.planMode = schedule.planMode;
  if (schedule.autonomy) patch.autonomy = schedule.autonomy;
  return Object.keys(patch).length > 0 ? patch : undefined;
}
