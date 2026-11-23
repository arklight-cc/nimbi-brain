import type { EmbedService } from '@arklight/nimbi-kernel';
import type { MemoryStore } from './store.ts';

/**
 * The embedding model's name with its weights (q8 and fp16 give slightly different vectors, so they are kept apart).
 * The name is sure only after an embed() call has resolved, so this makes one first.
 */
export async function embeddingModelId(embed: EmbedService): Promise<string> {
  await embed.embed(['x'], 'doc');
  return embed.model;
}

export type VectorSyncReport = { modelId: string; added: number; activated: boolean };

/**
 * Makes and saves the vectors events do not have yet (at start and after extraction).
 * After a change of model, the model in use is swapped only once every event has a vector of the new one.
 * The vectors are computed while awaiting (in another process), so call this outside a saving transaction.
 */
export async function syncVectors(store: MemoryStore, embed: EmbedService, modelId: string, opts: { batch?: number; signal?: AbortSignal } = {}): Promise<VectorSyncReport> {
  const batch = opts.batch ?? 8;
  let registered = store.embeddingModels().some((m) => m.id === modelId);
  let added = 0;
  for (;;) {
    if (opts.signal?.aborted) break;
    const todo = store.eventsWithoutVector(modelId, batch);
    if (!todo.length) break;
    const vecs = await embed.embed(
      todo.map((e) => e.summary),
      'doc',
    );
    if (!registered) {
      store.registerModel(modelId, vecs[0]!.length);
      registered = true;
    }
    const n = store.putVectors(
      modelId,
      todo.map((e, i) => ({ eventId: e.id, vec: vecs[i]! })),
    );
    added += n;
    if (n === 0) break; // all deleted while computing; the rest next time
  }
  if (!registered && store.eventCount() === 0) {
    // with no event yet, the model in use is still decided (the size comes from a first vector)
    const [v] = await embed.embed(['x'], 'doc');
    store.registerModel(modelId, v!.length);
  }
  const activated = store.activateIfComplete(modelId);
  return { modelId, added, activated };
}
