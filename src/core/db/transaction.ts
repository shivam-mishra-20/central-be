import mongoose, { type ClientSession } from 'mongoose';

/** A standalone server (a developer's own mongod) has no transactions. */
function transactionsUnsupported(error: unknown): boolean {
  const e = error as { code?: number; message?: string };
  return e?.code === 20 || /Transaction numbers are only allowed/i.test(String(e?.message ?? ''));
}

/**
 * Every write `work` makes with the session it is given, or none of them.
 *
 * May run `work` more than once (a write conflict is retried). Where the server
 * has no transactions it runs without a session, so order the writes to leave
 * the least harm if the last one fails.
 */
export async function inTransaction<T>(work: (session?: ClientSession) => Promise<T>): Promise<T> {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(() => work(session));
  } catch (error) {
    if (!transactionsUnsupported(error)) throw error;
    return work();
  } finally {
    await session.endSession();
  }
}
