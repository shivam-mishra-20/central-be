/**
 * The other names a batch goes by on the timetable: "10th adv(GSEB)" for the
 * batch "Advanced GSEB". An admin adds them in Batch Management, or while
 * reviewing an import, where a label nobody recognised is given its batch once
 * and remembered.
 *
 * A name or short name belongs to ONE batch of the organization. That is what
 * makes a match safe to apply without asking, so every path that adds a short
 * name or renames a batch checks it here.
 */

import { isValidObjectId } from 'mongoose';
import Batch, { type IBatch } from '../models/Batch';
import { tenantScope } from '../core/tenancy';
import { AliasError, normalizeLabel, requireAlias } from '../utils/labels';

type BatchRow = { _id: unknown; name: string; aliases?: string[] };

async function organizationBatches(): Promise<BatchRow[]> {
  return (await Batch.find({ ...tenantScope() })
    .select('name aliases')
    .lean()) as unknown as BatchRow[];
}

const isDuplicateKey = (error: unknown): boolean =>
  (error as { code?: number })?.code === 11000;

/**
 * Remember `label` as another name for this batch. Asking again for one it
 * already has changes nothing and is not an error.
 */
export async function addBatchAlias(
  batchId: string,
  label: unknown,
): Promise<{ batch: IBatch; added: boolean }> {
  const alias = requireAlias(label);
  const batches = await organizationBatches();
  const own = batches.find((batch) => String(batch._id) === String(batchId));
  if (!own) throw new AliasError(404, 'Batch not found');

  const owner = batches.find(
    (batch) =>
      batch !== own &&
      (normalizeLabel(batch.name) === alias ||
        (batch.aliases ?? []).includes(alias)),
  );
  if (owner)
    throw new AliasError(
      409,
      `"${alias}" already means the batch "${owner.name}".`,
    );

  const known =
    normalizeLabel(own.name) === alias || (own.aliases ?? []).includes(alias);
  try {
    const batch = known
      ? await Batch.findOne({ _id: own._id, ...tenantScope() })
      : await Batch.findOneAndUpdate(
          { _id: own._id, ...tenantScope() },
          { $addToSet: { aliases: alias } },
          { new: true },
        );
    if (!batch) throw new AliasError(404, 'Batch not found');
    return { batch: batch as IBatch, added: !known };
  } catch (error) {
    // Another admin gave it to a different batch at the same moment.
    if (isDuplicateKey(error))
      throw new AliasError(409, `"${alias}" already means another batch.`);
    throw error;
  }
}

/** Forget one. Removing a short name the batch does not have is not an error. */
export async function removeBatchAlias(
  batchId: string,
  label: unknown,
): Promise<IBatch> {
  if (!isValidObjectId(batchId)) throw new AliasError(404, 'Batch not found');
  const batch = await Batch.findOneAndUpdate(
    { _id: batchId, ...tenantScope() },
    { $pull: { aliases: requireAlias(label) } },
    { new: true },
  );
  if (!batch) throw new AliasError(404, 'Batch not found');
  return batch as IBatch;
}

/**
 * Refuses a new or changed batch name that is already another batch's short
 * name. Two batches with the same NAME are refused where they always were.
 */
export async function assertBatchNameIsNoAlias(
  name: unknown,
  exceptBatchId?: string,
): Promise<void> {
  const label = normalizeLabel(name);
  if (!label) return;
  const owner = (await organizationBatches()).find(
    (batch) =>
      String(batch._id) !== String(exceptBatchId ?? '') &&
      (batch.aliases ?? []).includes(label),
  );
  if (owner) {
    throw new AliasError(
      409,
      `"${String(name).trim()}" is a short name of the batch "${owner.name}". Remove it there first, or choose another name.`,
    );
  }
}
