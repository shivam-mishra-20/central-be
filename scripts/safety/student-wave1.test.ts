/**
 * Phase 3.1, Wave 1 — the rules, without a database.
 *
 * The behaviour over HTTP is student-wave1.e2e.test.ts. These are the parts a
 * later, unrelated change could quietly break: a model that gains a batch name
 * nobody renames, a new credential on the account, a plan that starts selling
 * an opt-in module.
 *
 *   npx ts-node --transpile-only scripts/safety/student-wave1.test.ts
 */

import './localHarness'; // first: it keeps .env out of the process
import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import { matchClassLevel, storedClassValue, type ResolvedClassLevel } from '../../src/core/config/orgConfig';
import { SUPPORTED_CLASS_VALUES, normalizeClassValue, toClassLabel } from '../../src/config/studentBatchConfig';
import {
  LEGACY_ROLE_PERMISSIONS,
  STANDARD_TEACHER_PERMISSIONS,
  SYSTEM_ROLE_TEMPLATES,
  teacherPermissionsFor,
} from '../../src/core/rbac/permissions';
import { CREDENTIAL_FIELDS, accountFields } from '../../src/core/accounts/projection';
import { duplicateAccountKey } from '../../src/core/accounts/uniqueness';
import { MODULES, allModuleKeys, expandDependencies, standardModuleKeys } from '../../src/core/entitlements/moduleRegistry';
import User, { USER_CODE_INDEX } from '../../src/models/User';
import { BATCH_NAME_FIELDS, BATCH_NAME_SNAPSHOTS } from '../../src/services/batchLifecycle';
import { Checks } from './e2eHarness';

const t = new Checks();
const same = (label: string, got: unknown, want: unknown) =>
  t.check(label, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);

/* ── Classes ─────────────────────────────────────────────────────────────── */

const level = (key: string, label: string, aliases: string[] = []): ResolvedClassLevel =>
  ({ key, label, aliases, order: 0 }) as unknown as ResolvedClassLevel;
const configuration = (custom: boolean, classLevels: ResolvedClassLevel[]) =>
  ({ classLevels, usingDefaults: { classLevels: !custom } }) as unknown as Parameters<typeof matchClassLevel>[1];

t.section('an institute with no classes of its own is matched exactly as before');
const standard = configuration(false, SUPPORTED_CLASS_VALUES.map((v) => level(v, toClassLabel(v))));
const spellings = [
  ...['6', '7', '8', '9', '10', '11', '12', '13', '1', '07'].flatMap((n) => [n, `Class ${n}`, `class${n}`, `Class-${n}`, `${n}th`, ` ${n} `, `CLASS ${n} `, `XI ${n}`, `Std ${n}`]),
  '', ' ', 'dropper', 'Dropper 12', 'XII', '11-12', 'Class', '110', 'null', undefined, null,
];
const differing = spellings.filter((s) => {
  const before = normalizeClassValue(s as string | undefined);
  const now = matchClassLevel(s, standard);
  return (before ? toClassLabel(before) : null) !== (now ? storedClassValue(now) : null);
});
same(`${spellings.length} spellings give the same class`, differing, []);

t.section('an institute with its own classes');
const own = configuration(true, [level('5', 'Class 5'), level('10', 'Grade Ten', ['10', 'X']), level('dropper', 'Dropper Batch'), level('jee-2yr', 'JEE (2 year)')]);
for (const [input, want] of [
  ['5', 'Class 5'], ['class 5', 'Class 5'], ['05', 'Class 5'], ['5th', 'Class 5'],
  ['x', 'Class 10'], ['Grade Ten', 'Class 10'], ['Grade 10', 'Class 10'], ['Std. 10', 'Class 10'],
  ['DROPPER', 'dropper'], ['dropper batch', 'dropper'], ['JEE (2 year)', 'jee-2yr'],
  ['7', null], ['12', null], ['Dropper 10', null], ['10 5', null], ['', null], [null, null], ['{"$ne":1}', null],
] as [string | null, string | null][]) {
  const found = matchClassLevel(input, own);
  same(`${JSON.stringify(input)} → ${want}`, found ? storedClassValue(found) : null, want);
}

/* ── Batch names ─────────────────────────────────────────────────────────── */

t.section('every field that holds a batch name is accounted for');
const modelsDir = path.resolve(__dirname, '../../src/models');
for (const file of fs.readdirSync(modelsDir)) if (/\.ts$/.test(file) && !/\.d\.ts$/.test(file)) require(path.join(modelsDir, file));

/** Fields with "batch" in their name that do not hold the name of a batch. */
const NOT_A_BATCH_NAME = /[bB]atch(Id|AssignedAt|AssignedBy)$|\.importBatch$|^OrgPolicy\.batch(\.mergeRules)?$/;
const schemaPaths = (schema: mongoose.Schema, prefix = ''): string[] =>
  Object.entries(schema.paths).flatMap(([name, type]) => {
    const nested = (type as unknown as { schema?: mongoose.Schema }).schema;
    return nested ? [`${prefix}${name}`, ...schemaPaths(nested, `${prefix}${name}.`)] : [`${prefix}${name}`];
  });
const pathsOf = new Map(mongoose.modelNames().map((name) => [name, new Set(schemaPaths(mongoose.model(name).schema))]));
const listed = new Set([...BATCH_NAME_FIELDS.map((f) => `${f.model.modelName}.${f.path}`), ...Object.keys(BATCH_NAME_SNAPSHOTS)]);
const mentioning = [...pathsOf].flatMap(([name, paths]) => [...paths].filter((p) => /batch/i.test(p)).map((p) => `${name}.${p}`));
t.check(`${pathsOf.size} models were read`, pathsOf.size > 60);
same('none is missing from both lists', mentioning.filter((f) => !listed.has(f) && !NOT_A_BATCH_NAME.test(f)), []);
same('every listed field exists', [...listed].filter((f) => !pathsOf.get(f.split('.')[0])?.has(f.slice(f.indexOf('.') + 1))), []);
const shape = (f: (typeof BATCH_NAME_FIELDS)[number]) => {
  const instance = f.model.schema.path(f.path)?.instance;
  if (f.holds === 'one') return instance === 'String';
  if (f.holds === 'list') return instance === 'Array';
  const [list, leaf] = f.path.split('.');
  const entries = f.model.schema.path(list) as unknown as { instance?: string; schema?: mongoose.Schema } | undefined;
  return entries?.instance === 'Array' && entries.schema?.path(leaf)?.instance === (f.holds === 'entries' ? 'String' : 'Array');
};
same('each is the shape the rename expects', BATCH_NAME_FIELDS.filter((f) => !shape(f)).map((f) => `${f.model.modelName}.${f.path}`), []);

/* ── Teachers ────────────────────────────────────────────────────────────── */

t.section('teacher permissions');
const legacy = LEGACY_ROLE_PERMISSIONS.teacher;
same(
  'the standard list is the legacy one without exactly these',
  legacy.filter((p) => !STANDARD_TEACHER_PERMISSIONS.includes(p)),
  ['students.delete', 'students.import', 'teachers.read', 'teachers.create', 'teachers.update', 'teachers.delete'],
);
t.check('and adds nothing', STANDARD_TEACHER_PERMISSIONS.every((p) => legacy.includes(p)));
for (const setting of [undefined, null, '', 'legacy', 'STANDARD']) t.check(`${JSON.stringify(setting)} means the legacy list`, teacherPermissionsFor(setting) === legacy);
t.check('"standard" means the standard one', teacherPermissionsFor('standard') === STANDARD_TEACHER_PERMISSIONS);
same(
  'students.export starts with administrators only',
  SYSTEM_ROLE_TEMPLATES.filter((r) => r.permissions.includes('students.export')).map((r) => r.key),
  ['admin'],
);

/* ── Accounts ────────────────────────────────────────────────────────────── */

t.section('account fields');
const realm = process.env.SERVICE_REALM;
process.env.SERVICE_REALM = 'existing';
same('the existing system leaves out the password only', accountFields(), '-password');
process.env.SERVICE_REALM = 'platform';
const hidden = accountFields().split(' ').map((f) => f.slice(1));
if (realm === undefined) delete process.env.SERVICE_REALM;
else process.env.SERVICE_REALM = realm;
same('the platform leaves out every credential', hidden, ['password', ...CREDENTIAL_FIELDS]);
same('an account has no other field that looks like one', Object.keys(User.schema.paths).filter((p) => /token|hash|secret|password|uid|otp/i.test(p) && !hidden.includes(p)), []);

t.section('codes');
t.check('the platform-wide code index is not declared', !User.schema.indexes().some(([key]) => JSON.stringify(key) === '{"empCode":1}'));
t.check('nor is the new one: a deploy must not migrate the live database', !User.schema.indexes().some(([key]) => 'empCode' in key));
same('the new one is unique, per organization, where there is a code', [USER_CODE_INDEX.key, USER_CODE_INDEX.unique, USER_CODE_INDEX.partialFilterExpression], [{ orgId: 1, empCode: 1 }, true, { empCode: { $exists: true } }]);
same(
  'duplicate-key errors are told apart',
  [{ empCode: 1 }, { orgId: 1, empCode: 1 }, { email: 1 }, { orgId: 1, email: 1 }, { phone: 1 }].map((keyPattern) => duplicateAccountKey({ code: 11000, keyPattern })),
  ['empCode', 'empCode', 'email', 'email', null],
);
same('and from everything else', [duplicateAccountKey(new Error('x')), duplicateAccountKey(null), duplicateAccountKey({ code: 11000 })], [null, null, null]);

/* ── Admissions ──────────────────────────────────────────────────────────── */

t.section('opt-in modules');
same('admissions is the only one', MODULES.filter((m) => m.optIn).map((m) => m.key), ['admissions']);
same('no institute has it by default', allModuleKeys().filter((k) => !standardModuleKeys().includes(k)), ['admissions']);
t.check('and no other module brings it along', !expandDependencies(standardModuleKeys()).includes('admissions'));

t.report();
