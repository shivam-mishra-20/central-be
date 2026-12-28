/**
 * The indexes the chat collections and the Community need, read from their
 * schemas, and one function that creates the missing ones. Used by
 * scripts/chat-indexes.ts.
 *
 * The existing database builds no index at boot (core/tenancy/dataSource.ts).
 * Without these, two taps at the same moment can open two chats between the
 * same two people or store one message twice, and every list reads the whole
 * collection. The Community needs its one for speed only.
 */
import ChatBlock from '../../models/ChatBlock';
import ChatConversation from '../../models/ChatConversation';
import ChatMember from '../../models/ChatMember';
import ChatMessage from '../../models/ChatMessage';
import ChatReport from '../../models/ChatReport';
import CommunityPost from '../../models/CommunityPost';

export interface ChatIndex {
  collection: string;
  key: Record<string, 1 | -1>;
  options: { unique?: true; partialFilterExpression?: Record<string, unknown> };
}

/** The part of a MongoDB database handle this needs. */
export interface IndexDb {
  collection(name: string): {
    indexes(): Promise<{ key: Record<string, unknown>; unique?: boolean }[]>;
    createIndex(key: ChatIndex['key'], options: ChatIndex['options']): Promise<string>;
  };
}

export type IndexState = 'present' | 'absent' | 'created' | 'not unique';

// What the tenancy plugin declares on every schema (orgId, branchId) is not the chat's.
const isPluginIndex = (key: object) => Object.keys(key).every((field) => /(^|\.)(orgId|branchId)$/.test(field));

export function chatIndexes(): ChatIndex[] {
  return [ChatConversation, ChatMember, ChatMessage, ChatBlock, ChatReport, CommunityPost].flatMap((model) =>
    model.schema
      .indexes()
      .filter(([key]) => !isPluginIndex(key))
      .map(([key, options]) => ({
        collection: model.collection.name,
        key: key as ChatIndex['key'],
        options: {
          ...(options?.unique ? { unique: true as const } : {}),
          ...(options?.partialFilterExpression
            ? { partialFilterExpression: options.partialFilterExpression as Record<string, unknown> }
            : {}),
        },
      })),
  );
}

/** Reads which indexes exist and, with `apply`, creates the missing ones. Never drops one. */
export async function ensureChatIndexes(db: IndexDb, apply: boolean): Promise<(ChatIndex & { state: IndexState })[]> {
  const result: (ChatIndex & { state: IndexState })[] = [];
  for (const index of chatIndexes()) {
    const collection = db.collection(index.collection);
    const existing = await collection.indexes().catch((error: { code?: number }) => {
      if (error?.code === 26) return []; // The collection does not exist yet.
      throw error;
    });
    const found = existing.find((other) => JSON.stringify(other.key) === JSON.stringify(index.key));
    let state: IndexState = 'absent';
    if (found) state = index.options.unique && !found.unique ? 'not unique' : 'present';
    else if (apply) {
      await collection.createIndex(index.key, index.options);
      state = 'created';
    }
    result.push({ ...index, state });
  }
  return result;
}
