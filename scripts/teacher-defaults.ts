/**
 * Which institutes' teachers still hold the wider, legacy permissions — and
 * switching one over once its administrator has been told.
 *
 * New institutes start with the standard teacher permissions: no deleting or
 * importing students, no managing teacher accounts. Older ones keep the legacy
 * list, because narrowing it takes something away from people who may be using
 * it. Nothing here happens in bulk: one institute, by name, at a time.
 *
 *   ts-node --transpile-only scripts/teacher-defaults.ts --database <name>                        report; read-only
 *   ts-node --transpile-only scripts/teacher-defaults.ts --database <name> --org <slug> --apply   switch one over
 *   ts-node --transpile-only scripts/teacher-defaults.ts --database <name> --org <slug> --revert  give it back
 *
 * `--database` has to equal the name in PLATFORM_MONGODB_URI. Running servers
 * notice within 15 seconds. Custom roles are never changed.
 */

import 'dotenv/config';
import mongoose from 'mongoose';
import { PERMISSIONS } from '../src/core/rbac/permissions';
import { platformDatabaseTarget, Refused } from './platformTarget';

const arg = (flag: string) => {
  const i = process.argv.indexOf(flag);
  return i > -1 ? process.argv[i + 1] : undefined;
};

async function main() {
  const { uri, name } = platformDatabaseTarget(arg('--database'));
  const apply = process.argv.includes('--apply');
  const revert = process.argv.includes('--revert');
  const slug = arg('--org');
  if (apply && revert) throw new Refused('Choose --apply or --revert.');
  if ((apply || revert) && !slug) throw new Refused('Name one institute with --org <slug>.');

  const client = new mongoose.mongo.MongoClient(uri, { serverSelectionTimeoutMS: 15_000 });
  await client.connect();
  try {
    const db = client.db(name);
    if (apply || revert) {
      const result = await db
        .collection('orgs')
        .updateOne({ slug }, apply ? { $set: { teacherPermissions: 'standard' } } : { $unset: { teacherPermissions: 1 } });
      if (!result.matchedCount) throw new Refused(`No institute "${slug}".`);
      console.log(`${slug}: ${apply ? 'standard' : 'legacy'} teacher permissions.`);
      return;
    }

    const orgs = await db
      .collection('orgs')
      .find({ teacherPermissions: { $ne: 'standard' } })
      .project({ slug: 1, name: 1 })
      .toArray();
    console.log(`Institutes on the legacy teacher permissions: ${orgs.length}`);
    for (const org of orgs) {
      const orgId = String(org._id);
      const systemRole = await db.collection('roles').findOne({ orgId, key: 'teacher', isSystem: true });
      const affected = await db.collection('users').countDocuments({
        orgId,
        role: 'teacher',
        $or: [
          { roleIds: { $exists: false } },
          { roleIds: { $size: 0 } },
          ...(systemRole ? [{ roleIds: systemRole._id }] : []),
        ],
      });
      console.log(`  ${org.slug}  (${org.name})  teachers affected: ${affected}`);
    }

    // `students.export` is new. A custom role that lists every OTHER permission
    // used to count as a full administrator and no longer does until it has it.
    const rest = PERMISSIONS.filter((p) => p !== 'students.export');
    const roles = await db
      .collection('roles')
      .find({ isSystem: { $ne: true }, permissions: { $all: rest, $ne: 'students.export' } })
      .project({ orgId: 1, key: 1 })
      .toArray();
    console.log(`\nCustom roles with every permission except the new students.export: ${roles.length}`);
    for (const role of roles) {
      console.log(`  organization ${role.orgId}  role "${role.key}"  — add students.export to keep it a full administrator`);
    }
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Refused ? `REFUSED: ${error.message}` : error);
  process.exitCode = 1;
});
