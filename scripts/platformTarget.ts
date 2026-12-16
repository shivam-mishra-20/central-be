/**
 * The platform database, for scripts that change it — and only if it was meant.
 *
 * PLATFORM_MONGODB_URI names it, and the operator has to type the same name, so
 * nothing happens by running a script in the wrong shell. The existing system's
 * database is refused whatever it is called.
 */

import { databaseNameOf } from '../src/core/realm/realm';
import { isLegacyDatabase } from '../src/core/tenancy/dataSource';
import { configureDnsForSrv } from './safety/lib';

export class Refused extends Error {}

export function platformDatabaseTarget(typedName: string | undefined): { uri: string; name: string } {
  const uri = (process.env.PLATFORM_MONGODB_URI || '').trim();
  const name = databaseNameOf(uri);
  if (!uri || !name) throw new Refused('PLATFORM_MONGODB_URI is not set, or names no database.');
  if (typedName !== name) {
    throw new Refused(`PLATFORM_MONGODB_URI names "${name}". Pass --database ${name} if that is the one you mean.`);
  }
  const existing = [process.env.MONGODB_URI, process.env.MONGO_URI].map((u) => databaseNameOf(u)?.toLowerCase());
  if (existing.includes(name.toLowerCase()) || isLegacyDatabase(uri)) {
    throw new Refused(`"${name}" is the existing system's database, which this does not apply to.`);
  }
  if (uri.startsWith('mongodb+srv://')) configureDnsForSrv();
  return { uri, name };
}
