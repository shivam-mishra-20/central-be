# Phase 3.1, Wave 2 — the student API

Branch `feat/phase-3.1-wave-1`, 2026-12-10, on top of
[Wave 1](phase-3.1-wave-1-student-management.md). For the **SaaS runtime only**:
clients call `/platform-api/students` and `/platform-api/academic-years`. On `/api`
(Abhigyan Gurukul) both addresses are as unknown as any other, and
`safety:student-baseline` still replays its 118 recorded answers.

No screen uses this yet. Screens are Wave 4; importing a file is Wave 3.

| Task | Where |
| --- | --- |
| T-7 Student service | `src/core/students/`. The API uses it, and the import will |
| T-8 Student fields, archiving, parents | `src/models/User.ts`, `src/core/guardians/guardians.ts` |
| T-10 API | `src/routes/api/studentRoutes.ts` |
| T-12 Safe CSV and Excel | `src/core/export/table.ts` (new dependency: `exceljs`) |
| T-14 Shared types | `platform-client-core/src/students.ts` |

## Endpoints

| | Permission | |
| --- | --- | --- |
| `GET /students` | `students.read` | `q`, `classLevel`, `batch`, `status`, `academicYearId`, `archived`, `sort`, `page`, `pageSize` (1–100) |
| `GET /students/export` | `students.export` | The same filters, `format=csv` or `xlsx` |
| `POST /students` | `students.create` | `access: 'invite'` also returns a sign-in link, once |
| `POST /students/bulk` | `students.update` | `move`, `archive`, `restore` or `invite`, up to 500 students |
| `GET`, `PATCH /students/:id` | `students.read`, `students.update` | |
| `POST /students/:id/archive`, `/restore` | `students.update` | `reason`: `inactive`, `alumni` or `transferred` |
| `DELETE /students/:id` | `students.delete` | Archived or rejected, with nothing on record |
| `GET /academic-years` | `classes.read` | |
| `POST`, `PATCH /academic-years`, `…/:id/make-current` | `classes.manage` | |

The exact shapes and error codes are in `platform-client-core/src/students.ts`.
A refusal is always `{ code, message, fields? }`.

- **The institute is the one that signed in.** A request that names one anywhere
  is refused (`TENANT_FIELD_REJECTED`). An id from another institute, an unknown id
  and a malformed one get the same 404.
- **Only known fields and filters are accepted.** A misspelt filter is a 400, not an
  export of everyone.
- **Every change and export is in the audit log**, with ids, counts and field names,
  never what was typed about a person. An export is logged before it is sent.

## How it behaves

**Archiving** sets `archivedAt`. From then on the student cannot sign in, their
sessions and open connections end, their phones stop being notified, they are in no
list or audience, their parents no longer see them, and their seat is free. Everything
they did is kept. Restoring undoes all of it except the ended sessions, and needs a
free seat. If their batch has been deleted in the meantime they have to be given
another one first.

**Deleting** is for an account made by mistake. Any attempt, result, attendance,
doubt, comment, course progress or parent link refuses it (`STUDENT_HAS_RECORDS`, with
the counts). `src/core/students/records.ts` lists everything that refers to a student;
`safety:student-rules` fails when a model gains a reference that is not in it.

**Parents** prove a relationship with the student's code and a phone number. Once
the institute has recorded a guardian's number, only a recorded number is accepted.
Before, it was the number on the student's own account, which the student can change.

**Academic years** are optional. A new student joins the current year unless the
request says otherwise. Nothing else in the application reads them yet.

**Downloads.** A cell that a spreadsheet would run as a formula is written as text,
with a leading apostrophe. The exam `results.csv` is written the same way, on both
realms; ordinary values in it are unchanged to the letter.

| Variable | Default | Effect |
| --- | --- | --- |
| `STUDENT_EXPORT_MAX` | 20 | Exports per user before 429 |
| `STUDENT_EXPORT_WINDOW_MS` | 3600000 | The window they are counted in |
| `STUDENT_EXPORT_MAX_ROWS` | 20000 | Students in one file; more is 413 `EXPORT_TOO_LARGE` |

## Runbook

Deploying changes no data and builds no index. All new fields are optional.

**Before the first institute uses it:** MG-1 from Wave 1. Without any index on codes,
two people saving the same code at the same moment can both succeed.

**MG-3 — indexes.** Needs its own approval. Run from a shell whose
`PLATFORM_MONGODB_URI` is the platform database:

```bash
R="npx ts-node --transpile-only scripts/student-indexes.ts"
$R                             # the plan; connects to nothing
$R --check --database <name>   # read-only
$R --build --database <name>
```

It builds `orgId_1_key_1` and `one_current_year_per_org` on `academicyears`, and
`student_list` on `users`. Until then the API works, but large lists are slower and
only the application's own checks prevent two years of one name. To undo, drop the
indexes by name.

## Verification

```bash
npm run safety:student-rules      # Wave 1: 43 checks, Wave 2: 83; no database
npm run safety:student-wave2      # 260 checks, two institutes over HTTP
npm run safety:student-wave1      # 139 checks
npm run safety:student-baseline   # 118 recorded answers of the existing system
```

All but the first need `TEST_MONGO_URI`: a local MongoDB replica set, database `test`.
`E2E_TENANT_ENFORCEMENT=enforce` repeats the Wave 1 and Wave 2 suites in enforce mode.

## Rollback

Revert the code; the new fields and the `academicyears` collection can stay.

**Look for archived students first.** Older code does not know `archivedAt`: it would
let them sign in again, notify them and count their seats.

```js
db.users.countDocuments({ archivedAt: { $ne: null } })
```

## Known limits

- `DELETE /api/users/:id` still deletes a student whatever they have on record. The
  older account endpoints stay as they are until the screens that use them are
  replaced (T-17). They do refuse to edit, approve, reject or invite an archived
  student (409 `STUDENT_ARCHIVED`).
- An archived student is not in `GET /api/users`, so until Wave 4 they can be found
  and restored only through this API.
- There is no email provider: invitation links are returned for the institute to
  pass on.
- `npm audit` lists advisories under `exceljs`. The serious one (`unzipper`) is in its
  streaming reader, which nothing here loads a file with. Wave 3, which will read
  uploaded files, must not use that reader.
- Weekly parent summaries that were already delivered stay readable after the student
  is archived. That feature is off.
