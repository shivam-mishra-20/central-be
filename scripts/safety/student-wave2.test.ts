/**
 * Phase 3.1, Wave 2 — the rules of the student API, without a database.
 *
 * The behaviour over HTTP is student-wave2.e2e.test.ts. These are the parts a
 * later, unrelated change could quietly break: a model that starts referring to
 * students, a personal field that stops being hidden, an export that stops
 * guarding its cells.
 *
 *   npx ts-node --transpile-only scripts/safety/student-wave2.test.ts
 */

import './localHarness'; // first: it keeps .env out of the process
import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import User, { STUDENT_LIST_INDEX } from '../../src/models/User';
import AcademicYear from '../../src/models/AcademicYear';
import { csvLine, safeCell } from '../../src/core/export/table';
import { seatOf } from '../../src/core/subscriptions/usage';
import { INSTITUTE_ACCOUNT_CLAUSE, applyInstituteAudience, instituteStudentFilter } from '../../src/utils/instituteAudience';
import { credentialRefusal } from '../../src/middlewares/authMiddleware';
import { StudentError } from '../../src/core/students/errors';
import * as input from '../../src/core/students/input';
import { DETAIL_FIELDS, SUMMARY_FIELDS, accessOf, statusOf, toDetail, toSummary, type StudentRecord } from '../../src/core/students/projection';
import { STUDENT_BELONGINGS, STUDENT_LEFT_BEHIND, STUDENT_RECORDS } from '../../src/core/students/records';
import { Checks } from './e2eHarness';

const t = new Checks();
const same = (label: string, got: unknown, want: unknown) =>
  t.check(label, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
/** The refusal as "CODE: fields", or what was accepted. */
const refusal = (work: () => unknown): string => {
  try {
    return `accepted ${JSON.stringify(work())}`;
  } catch (error) {
    if (!(error instanceof StudentError)) throw error;
    return [error.code, ...Object.keys(error.details.fields ?? {})].join(' ');
  }
};

/* ── References ──────────────────────────────────────────────────────────── */

t.section('everything that refers to a student is accounted for');
const modelsDir = path.resolve(__dirname, '../../src/models');
for (const file of fs.readdirSync(modelsDir)) if (/\.ts$/.test(file) && !/\.d\.ts$/.test(file)) require(path.join(modelsDir, file));
type Path = { options?: any; caster?: any; schema?: mongoose.Schema };
const pathsOf = (schema: mongoose.Schema, prefix = ''): [string, Path][] =>
  Object.entries(schema.paths).flatMap(([name, type]) => {
    const nested = (type as unknown as Path).schema;
    return nested ? pathsOf(nested, `${prefix}${name}.`) : [[`${prefix}${name}`, type as unknown as Path] as [string, Path]];
  });
/** Fields that refer to an account, but never a student's: staff, parents and public learners. */
const NOT_A_STUDENT = /(By|\.by|[oO]wner(Id|\.id)?|instructor|[tT]eacher|actorId|parentId|learnerId)$/;
const refersToStudent = ([name, type]: [string, Path]) =>
  !NOT_A_STUDENT.test(name) &&
  (type.options?.ref === 'User' || type.caster?.options?.ref === 'User' || /(^|\.)(user|student)s?(Ids?)?$|(User|Student)Ids?$/.test(name));
const references = mongoose.modelNames().flatMap((name) =>
  pathsOf(mongoose.model(name).schema).filter(refersToStudent).map(([p]) => `${name}.${p}`),
);
const listed = [
  ...[...STUDENT_RECORDS, ...STUDENT_BELONGINGS].map((r) => `${r.model.modelName}.${r.path}`),
  ...Object.keys(STUDENT_LEFT_BEHIND),
];
t.check(`${references.length} references were found`, references.length > 20, references.join());
same('none is missing from all three lists', references.filter((r) => !listed.includes(r) && !r.startsWith('Org.')), []);
same('none is in two', listed.filter((r, i) => listed.indexOf(r) !== i), []);
const exists = (r: string) => Boolean(mongoose.model(r.split('.')[0]).schema.path(r.slice(r.indexOf('.') + 1)));
same('every one listed exists', listed.filter((r) => !exists(r)), []);

/* ── Personal fields ─────────────────────────────────────────────────────── */

t.section('what an account gives away');
const hidden = ['dateOfBirth', 'gender', 'guardians', 'archivedBy'];
same('personal details load only when asked for', hidden.filter((f) => (User.schema.path(f) as unknown as Path).options?.select !== false), []);
const blank = new User({ name: 'x', email: 'x@x.test', password: 'x' }).toObject() as Record<string, unknown>;
same('a new account has none of the new fields', [...hidden, 'archivedAt', 'studentStatus', 'academicYearId'].filter((f) => f in blank), []);
const record: StudentRecord & Record<string, unknown> = {
  _id: new mongoose.Types.ObjectId(),
  name: 'Asha',
  email: 'asha@x.test',
  status: 'approved',
  classLevel: 'dropper',
  inviteTokenHash: 'SECRET',
  inviteExpiresAt: new Date(Date.now() + 1000),
  password: 'SECRET',
  pushToken: 'SECRET',
  tokenVersion: 3,
  orgId: 'SECRET',
};
const classes = { classLevels: [{ key: 'dropper', label: 'Dropper Batch', aliases: [], order: 0 }], usingDefaults: { classLevels: false } } as unknown as Parameters<typeof toSummary>[1];
const answers = JSON.stringify([toSummary(record, classes), toDetail(record, classes, null)]);
t.check('an answer has only the fields named for it', !/SECRET|tokenVersion|password|Hash|orgId/.test(answers), answers);
same('a class is shown as the institute calls it', [toSummary(record, classes)].map((s) => [s.classLevel, s.classKey, s.classLabel]), [['dropper', 'dropper', 'Dropper Batch']]);
same('one it no longer has keeps its name, without a key', [toSummary({ ...record, classLevel: 'Class 4' }, classes)].map((s) => [s.classKey, s.classLabel]), [[null, 'Class 4']]);
t.check('a list loads no personal detail', !hidden.some((f) => SUMMARY_FIELDS.split(' ').includes(f)) && hidden.every((f) => DETAIL_FIELDS.split(' ').includes(f)));

/* ── Archived ────────────────────────────────────────────────────────────── */

t.section('archived');
const at = new Date();
same('it is the status, whatever the approval says', [
  statusOf({ status: 'approved' }), statusOf({ status: 'pending' }), statusOf({ status: 'rejected' }), statusOf({}),
  statusOf({ status: 'approved', archivedAt: at }), statusOf({ status: 'approved', archivedAt: at, studentStatus: 'alumni' }), statusOf({ status: 'approved', archivedAt: null }),
], ['active', 'pending', 'rejected', 'active', 'inactive', 'alumni', 'active']);
same('it frees the seat', [seatOf({ role: 'student', status: 'approved' }), seatOf({ role: 'student', status: 'approved', archivedAt: null }), seatOf({ role: 'student', status: 'approved', archivedAt: at })], ['students', 'students', null]);
t.check('it closes every session', credentialRefusal({ tv: 0 }, { status: 'approved', archivedAt: at })?.code === 'ACCOUNT_DISABLED' && credentialRefusal({ tv: 0 }, { status: 'approved' }) === null);
same('it takes a student out of every audience', [INSTITUTE_ACCOUNT_CLAUSE, instituteStudentFilter({ batch: 'A' }), applyInstituteAudience({ role: 'teacher' })], [
  { accountType: { $ne: 'PUBLIC_LEARNER' }, archivedAt: null },
  { role: 'student', accountType: { $ne: 'PUBLIC_LEARNER' }, archivedAt: null, batch: 'A' },
  { role: 'teacher', accountType: { $ne: 'PUBLIC_LEARNER' }, archivedAt: null },
]);

t.section('signing in');
const soon = new Date(Date.now() + 60_000);
same('none, invited, expired, active', [
  accessOf({ inviteTokenHash: 'h', inviteExpiresAt: new Date(0) }),
  accessOf({ inviteTokenHash: 'h', inviteExpiresAt: soon, invitedAt: at }),
  accessOf({ inviteTokenHash: 'h', inviteExpiresAt: new Date(0), invitedAt: at }),
  accessOf({}),
], ['none', 'invited', 'expired', 'active']);

/* ── Input ───────────────────────────────────────────────────────────────── */

t.section('what can be sent');
const student = { name: ' Asha  Rao ', email: 'Asha@X.Test', empCode: ' S-1 ', classLevel: '10', access: 'none' };
same('a student, tidied', input.readNewStudent(student), { student: { name: 'Asha Rao', email: 'asha@x.test', empCode: 'S-1', classLevel: '10' }, access: 'none' });
same('everything missing is named at once', refusal(() => input.readNewStudent({})), 'INVALID_FIELDS name email empCode classLevel access');
for (const [label, extra, field] of [
  ['an unknown field', { nmae: 'x' }, 'nmae'],
  ['a password', { password: 'x' }, 'password'],
  ['a role', { role: 'admin' }, 'role'],
  ['a status', { status: 'approved' }, 'status'],
  ['archivedAt', { archivedAt: null }, 'archivedAt'],
  ['an operator for a name', { name: { $ne: 1 } }, 'name'],
  ['a name of blanks', { name: ' \t ' }, 'name'],
  ['a name too long', { name: 'x'.repeat(81) }, 'name'],
  ['a control character', { name: 'a\u0000b' }, 'name'],
  ['an email without a domain', { email: 'a@b' }, 'email'],
  ['a phone with letters', { phone: '98765abcde' }, 'phone'],
  ['a phone too short to compare', { phone: '12345' }, 'phone'],
  ['a birthday that is not a date', { dateOfBirth: '2011-02-30' }, 'dateOfBirth'],
  ['one with a time', { dateOfBirth: '2011-02-03T00:00:00Z' }, 'dateOfBirth'],
  ['one in the future', { dateOfBirth: '2999-01-01' }, 'dateOfBirth'],
  ['an unknown gender', { gender: 'x' }, 'gender'],
  ['a year that is not an id', { academicYearId: '2026-27' }, 'academicYearId'],
  ['five guardians', { guardians: Array(5).fill({ name: 'G', phone: '9876543210' }) }, 'guardians'],
  ['a guardian without a phone', { guardians: [{ name: 'G' }] }, 'guardians'],
  ['a guardian with something else', { guardians: [{ name: 'G', phone: '9876543210', userId: 'x' }] }, 'guardians'],
  ['two main contacts', { guardians: [1, 2].map(() => ({ name: 'G', phone: '9876543210', isPrimary: true })) }, 'guardians'],
] as [string, object, string][]) {
  same(`${label} is refused`, refusal(() => input.readNewStudent({ ...student, ...extra })), `INVALID_FIELDS ${field}`);
}
const family = [{ name: 'G One', phone: '+91 98765-43210', relation: '' }, { name: 'G Two', phone: '9876543211', email: 'G@X.test', relation: 'Mother' }];
same('the first guardian is the main contact unless another is', input.readStudentChanges({ guardians: family }).guardians, [
  { name: 'G One', phone: '+91 98765-43210', isPrimary: true },
  { name: 'G Two', phone: '9876543211', relation: 'Mother', email: 'g@x.test', isPrimary: false },
]);
same('optional fields can be cleared', input.readStudentChanges({ phone: '', gender: null, dateOfBirth: null, guardians: [], batch: '', academicYearId: null }), { phone: null, gender: null, dateOfBirth: null, guardians: null, batch: null, academicYearId: null });
for (const field of ['name', 'email', 'empCode', 'classLevel']) same(`${field} cannot`, [null, ''].map((v) => refusal(() => input.readStudentChanges({ [field]: v }))), Array(2).fill(`INVALID_FIELDS ${field}`));
same('a change of nothing is refused', [{}, undefined, null].map((b) => refusal(() => input.readStudentChanges(b))), Array(3).fill('INVALID_FIELDS'));
same('so are a list and a word', [[], 'x'].map((b) => refusal(() => input.readStudentChanges(b))), Array(2).fill('INVALID_FIELDS'));
same('how a student may sign in is decided when they are created', refusal(() => input.readStudentChanges({ access: 'invite' })), 'INVALID_FIELDS access');

t.section('an institute cannot be sent');
for (const [label, value] of [
  ['orgId', { orgId: 'x' }], ['orgID', { orgID: 'x' }], ['org_id', { org_id: null }], ['in a list', { guardians: [{ orgId: 'x' }] }],
  ['as an operator', { $set: { orgId: 'x' } }], ['in a dotted path', { 'x.orgId': 1, orgId: 1 }], ['in a bracketed filter', { filter: { orgid: 'x' } }],
] as [string, unknown][]) same(label, refusal(() => input.refuseTenantFields({}, value)), 'TENANT_FIELD_REJECTED');
same('other names are fine', refusal(() => input.refuseTenantFields({ q: 'orgId' }, { organisation: 1, organiser: { id: 2 } }, undefined, null, 'orgId')), 'accepted undefined');

t.section('filters');
same('the first page, when nothing is asked', input.readPage({}), { page: 1, pageSize: 25 });
same('blank ones are ignored', input.readPage({ q: '', status: '', page: '2', pageSize: '100' }), { page: 2, pageSize: 100 });
for (const [label, query, field] of [
  ['page 0', { page: '0' }, 'page'], ['page -1', { page: '-1' }, 'page'], ['page 1.5', { page: '1.5' }, 'page'],
  ['101 to a page', { pageSize: '101' }, 'pageSize'], ['an unknown order', { sort: 'password' }, 'sort'], ['an unknown status', { status: 'approved' }, 'status'],
  ['an unknown filter', { class: '10' }, 'class'], ['an operator', { q: { $ne: '' } }, 'q'], ['a filter given twice', { batch: ['a', 'b'] }, 'batch'],
  ['a long search', { q: 'x'.repeat(81) }, 'q'], ['a year that is not an id', { academicYearId: 'x' }, 'academicYearId'],
  ['alumni who are not archived', { status: 'alumni', archived: 'exclude' }, 'archived'], ['active and archived', { status: 'active', archived: 'only' }, 'archived'],
] as [string, object, string][]) same(`${label} is refused`, [refusal(() => input.readPage(query)), refusal(() => input.readExport(query))].filter((r) => r === `INVALID_FILTER ${field}`).length > 0, true);

t.section('many at once');
const ids = (n: number) => Array.from({ length: n }, () => String(new mongoose.Types.ObjectId()));
same('500 are fine, and a repeated one is one', [input.readBulk({ ids: ids(500), action: 'archive' }).ids.length, input.readBulk({ ids: ['a', 'a'], action: 'archive' }).ids.length], [500, 1]);
same('501, none and an unknown action are not', [refusal(() => input.readBulk({ ids: ids(501), action: 'archive' })), refusal(() => input.readBulk({ ids: [], action: 'archive' })), refusal(() => input.readBulk({ ids: ids(1), action: 'delete' }))], ['INVALID_FIELDS ids', 'INVALID_FIELDS ids', 'INVALID_FIELDS action']);
same('a move needs somewhere to go', refusal(() => input.readBulk({ ids: ids(1), action: 'move' })), 'INVALID_FIELDS');
same('an archive does not', refusal(() => input.readBulk({ ids: ids(1), action: 'archive', classLevel: '10' })), 'INVALID_FIELDS classLevel');

/* ── Downloads ───────────────────────────────────────────────────────────── */

t.section('cells');
const formulas = ['=1+1', '+SUM(A1)', '-2+3', '@x', '\t=1', '\r=1', '\n=1', '  =1', '＝1', '-', '+91-98765-43210', '=HYPERLINK("http://x","y")', '+1(2)'];
same('anything that could be a formula is made text', formulas.filter((f) => safeCell(f) !== `'${f}`), []);
const plain = ['', 'Asha', "O'Brien", '-4', '+2.5', '-0.25', '+919876543210', '+91 98765 43210', 'a=b', '2026-12-10', 'S-101', 'x@y.test', '12%'];
same('anything else is left alone', plain.filter((p) => safeCell(p) !== p), []);
same('empty values are empty, numbers are themselves', [null, undefined, 0, -3, 2.5, false].map(safeCell), ['', '', '0', '-3', '2.5', 'false']);
same('a line of CSV', csvLine(['a,b', 'say "hi"', 'two\nlines', '=1,2', null, 5]), `"a,b","say ""hi""","two\nlines","'=1,2",,5`);
// What results.csv did before it used this: the same for every ordinary value.
const before = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
same('an ordinary results sheet is unchanged to the letter', csvLine([...plain, 'a,b', 'say "hi"', 'two\nlines']), [...plain, 'a,b', 'say "hi"', 'two\nlines'].map(before).join(','));
const byHand = fs
  .readdirSync(path.resolve(__dirname, '../../src'), { recursive: true, encoding: 'utf8' })
  .filter((f) => f.endsWith('.ts') && !/core[\\/]export[\\/]/.test(f))
  .filter((f) => /text\/csv/.test(fs.readFileSync(path.resolve(__dirname, '../../src', f), 'utf8')))
  .filter((f) => !/core\/export\/table/.test(fs.readFileSync(path.resolve(__dirname, '../../src', f), 'utf8')));
same('no other file writes its own CSV', byHand, []);

/* ── Indexes ─────────────────────────────────────────────────────────────── */

t.section('a deploy builds no index');
t.check('the student list index is not declared', !User.schema.indexes().some(([, options]) => options?.name === STUDENT_LIST_INDEX.name) && !User.schema.indexes().some(([key]) => 'archivedAt' in key));
const years = AcademicYear.schema as unknown as { options: { autoIndex?: boolean; autoCreate?: boolean } };
same('academic years neither build nor create anything', [years.options.autoIndex, years.options.autoCreate], [false, false]);
same('both of their indexes are unique and per institute', AcademicYear.schema.indexes().map(([key, options]) => [Object.keys(key)[0], options?.unique]), [['orgId', true], ['orgId', true]]);

t.report();
