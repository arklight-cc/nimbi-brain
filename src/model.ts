import type { LlmProvider, LlmRole, ModuleContext } from '@arklight/nimbi-kernel';

/** The language model for a role, or null when there is none (no llm module, or that role not set). */
export function modelFor(services: ModuleContext['services'], role: LlmRole): LlmProvider | null {
  if (!services.has('llm')) return null;
  try {
    return services.get('llm').forRole(role);
  } catch {
    return null;
  }
}

/** The language model set for replies to one person ('owner', an id, 'others'), or null (then the job's is used). */
export function personModel(services: ModuleContext['services'], who: string): LlmProvider | null {
  return services.has('llm') ? (services.get('llm').forPerson?.(who) ?? null) : null;
}
