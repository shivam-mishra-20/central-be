/**
 * Mongoose models backed by an in-memory store, for suites that drive the REAL
 * routes over HTTP on a machine with no database.
 *
 * ── What it replaces, and what it does not ──────────────────────────────────
 * The statics a route calls (find, findOne, findById, findOneAndUpdate,
 * updateMany, deleteMany, …) and `Document.prototype.save` are swapped for
 * versions that read and write plain arrays, one per model. Everything above
 * them is real: the schema (a save still runs validation and the model's
 * pre('validate') hooks), the router, its middleware and handlers.
 *
 * What it does NOT reproduce is MongoDB itself: no indexes, no aggregation,
 * none of the query hooks a plugin registers, and no transactions: `startSession` answers as a server without
 * them does, so `inTransaction` runs its work with no session. An operator the evaluator does not know throws,
 * so a test can never pass by silently ignoring part of a query.
 *
 * Two things readers rely on are reproduced: a path declared `select: false` is
 * left out unless the query asks for it (`+path`), and a model that has an
 * `orgId` is read within the organization in context, as the tenancy plugin
 * does, whenever enforcement is on (the harness turns it off by default).
 *
 * Install it before the first query; `reset()` empties every collection.
 */

// Every `any` here stands for "a Mongo document or query of any shape" — the
// evaluator is deliberately schema-agnostic.
/* eslint-disable @typescript-eslint/no-explicit-any */

import mongoose from 'mongoose';
import { currentOrgId, readFilterFor } from '../../src/core/tenancy';

type Doc = Record<string, any>;

const store = new Map<string, Doc[]>();

function rowsOf(modelName: string): Doc[] {
  let rows = store.get(modelName);
  if (!rows) {
    rows = [];
    store.set(modelName, rows);
  }
  return rows;
}

// ── Values ──────────────────────────────────────────────────────────────────

function isObjectId(v: unknown): boolean {
  return v instanceof mongoose.Types.ObjectId;
}

function isPlainObject(v: unknown): boolean {
  return Object.prototype.toString.call(v) === '[object Object]' && !isObjectId(v);
}

/** Comparable form: ObjectIds by their hex string, Dates by time. */
function norm(v: any): any {
  if (isObjectId(v)) return String(v);
  if (v instanceof Date) return v.getTime();
  return v;
}

function same(a: any, b: any): boolean {
  return norm(a) === norm(b);
}

function cmp(a: any, b: any): number {
  const x = norm(a);
  const y = norm(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

function getPath(doc: Doc, path: string): any {
  return path.split('.').reduce<any>((v, key) => {
    if (v === null || v === undefined) return undefined;
    if (!Array.isArray(v) || /^\d+$/.test(key)) return v[key];
    // "list.field" reads that field of every entry, as MongoDB does.
    const found = v.map((item) => item?.[key]).filter((x) => x !== undefined);
    return found.length ? found : undefined;
  }, doc);
}

function clone<T>(v: T): T {
  if (v instanceof Date) return new Date(v.getTime()) as any;
  if (isObjectId(v)) return v;
  if (Array.isArray(v)) return v.map(clone) as any;
  if (v && typeof v === 'object') {
    const out: Doc = {};
    for (const [k, x] of Object.entries(v as Doc)) out[k] = clone(x);
    return out as T;
  }
  return v;
}

// ── Query evaluation ────────────────────────────────────────────────────────

function candidates(raw: any): any[] {
  return Array.isArray(raw) ? [raw, ...raw] : [raw];
}

function regexOf(pattern: any, options?: string): RegExp {
  return pattern instanceof RegExp
    ? pattern
    : new RegExp(String(pattern), options ?? '');
}

function matchesValue(raw: any, cond: any): boolean {
  const present = raw !== undefined && raw !== null;
  if (cond === null)
    return !present || (Array.isArray(raw) && raw.some((v) => v === null));
  if (cond instanceof RegExp)
    return candidates(raw).some((v) => typeof v === 'string' && cond.test(v));
  if (
    typeof cond !== 'object' ||
    cond instanceof Date ||
    isObjectId(cond) ||
    Array.isArray(cond)
  ) {
    if (Array.isArray(cond))
      return JSON.stringify(raw) === JSON.stringify(cond);
    return candidates(raw).some((v) => same(v, cond));
  }
  const ops = Object.keys(cond);
  if (!ops.every((op) => op.startsWith('$'))) {
    // An embedded-document equality match.
    return JSON.stringify(raw) === JSON.stringify(cond);
  }
  return ops.every((op) => {
    const arg = cond[op];
    switch (op) {
      case '$eq':
        return matchesValue(raw, arg);
      case '$ne':
        return !matchesValue(raw, arg);
      case '$in':
        return (arg as any[]).some((x) => matchesValue(raw, x));
      case '$nin':
        return !(arg as any[]).some((x) => matchesValue(raw, x));
      case '$exists':
        return arg ? raw !== undefined : raw === undefined;
      case '$gt':
        return (
          present &&
          candidates(raw).some(
            (v) => v !== null && v !== undefined && cmp(v, arg) > 0,
          )
        );
      case '$gte':
        return (
          present &&
          candidates(raw).some(
            (v) => v !== null && v !== undefined && cmp(v, arg) >= 0,
          )
        );
      case '$lt':
        return (
          present &&
          candidates(raw).some(
            (v) => v !== null && v !== undefined && cmp(v, arg) < 0,
          )
        );
      case '$lte':
        return (
          present &&
          candidates(raw).some(
            (v) => v !== null && v !== undefined && cmp(v, arg) <= 0,
          )
        );
      case '$size':
        return Array.isArray(raw) && raw.length === arg;
      case '$regex': {
        const re = regexOf(arg, cond.$options);
        return candidates(raw).some((v) => typeof v === 'string' && re.test(v));
      }
      case '$options':
        return true; // read with $regex
      case '$not':
        return !matchesValue(raw, arg);
      case '$elemMatch':
        return (
          Array.isArray(raw) &&
          raw.some((item) =>
            item && typeof item === 'object' && !Array.isArray(item)
              ? matches(item, arg)
              : matchesValue(item, arg),
          )
        );
      default:
        throw new Error(`memoryModels: unsupported query operator ${op}`);
    }
  });
}

export function matches(doc: Doc, query: Doc | null | undefined): boolean {
  if (!query) return true;
  return Object.entries(query).every(([key, cond]) => {
    if (key === '$and') return (cond as Doc[]).every((q) => matches(doc, q));
    if (key === '$or') return (cond as Doc[]).some((q) => matches(doc, q));
    if (key === '$nor') return !(cond as Doc[]).some((q) => matches(doc, q));
    if (key.startsWith('$'))
      throw new Error(`memoryModels: unsupported top-level operator ${key}`);
    return matchesValue(getPath(doc, key), cond);
  });
}

// ── What a reader is given ──────────────────────────────────────────────────

/** The filter as the tenancy plugin would narrow it. */
function scoped(model: any, filter: Doc = {}): Doc {
  if (!model.schema.path('orgId')) return filter;
  const own = readFilterFor(currentOrgId());
  return own ? { $and: [filter, own] } : filter;
}

/** Paths declared `select: false`. */
function hiddenPaths(model: any): string[] {
  const hidden: string[] = [];
  model.schema.eachPath((path: string, type: any) => {
    if (type.options?.select === false) hidden.push(path);
  });
  return hidden;
}

function plusPaths(spec: unknown): string[] {
  return typeof spec === 'string'
    ? spec.split(/\s+/).filter((f) => f.startsWith('+')).map((f) => f.slice(1))
    : [];
}

function withoutHidden(model: any, row: Doc, shown: ReadonlySet<string>): Doc {
  for (const path of hiddenPaths(model))
    if (!shown.has(path)) unsetPath(row, path);
  return row;
}

// ── Updates ─────────────────────────────────────────────────────────────────

function setPath(doc: Doc, path: string, value: any): void {
  const keys = path.split('.');
  let target = doc;
  for (const key of keys.slice(0, -1)) {
    if (!target[key] || typeof target[key] !== 'object') target[key] = {};
    target = target[key];
  }
  target[keys[keys.length - 1]] = value;
}

function unsetPath(doc: Doc, path: string): void {
  const keys = path.split('.');
  const parent = keys
    .slice(0, -1)
    .reduce<any>((v, k) => (v ? v[k] : undefined), doc);
  if (parent) delete parent[keys[keys.length - 1]];
}

function applyUpdate(doc: Doc, update: Doc, inserting = false): void {
  for (const [key, value] of Object.entries(update ?? {})) {
    switch (key) {
      case '$set':
        for (const [p, v] of Object.entries(value as Doc))
          setPath(doc, p, clone(v));
        break;
      case '$setOnInsert':
        if (inserting)
          for (const [p, v] of Object.entries(value as Doc))
            setPath(doc, p, clone(v));
        break;
      case '$unset':
        for (const p of Object.keys(value as Doc)) unsetPath(doc, p);
        break;
      case '$inc':
        for (const [p, v] of Object.entries(value as Doc))
          setPath(doc, p, (Number(getPath(doc, p)) || 0) + Number(v));
        break;
      case '$push':
        for (const [p, v] of Object.entries(value as Doc))
          setPath(doc, p, [...(getPath(doc, p) ?? []), clone(v)]);
        break;
      case '$addToSet':
        for (const [p, v] of Object.entries(value as Doc)) {
          const list = getPath(doc, p) ?? [];
          if (!list.some((x: any) => same(x, v)))
            setPath(doc, p, [...list, clone(v)]);
        }
        break;
      case '$pull':
        for (const [p, v] of Object.entries(value as Doc))
          setPath(
            doc,
            p,
            // `{ field: value }` pulls every entry whose field matches, as in
            // MongoDB; a plain value pulls the entries equal to it.
            (getPath(doc, p) ?? []).filter((x: any) =>
              isPlainObject(x) && isPlainObject(v) ? !matches(x, v) : !matchesValue(x, v),
            ),
          );
        break;
      default:
        if (key.startsWith('$'))
          throw new Error(`memoryModels: unsupported update operator ${key}`);
        // A bare field in an update document is a $set, as in Mongoose.
        setPath(doc, key, clone(value));
    }
  }
  doc.updatedAt = new Date();
}

/**
 * An upsert that matched nothing: a new row built, as MongoDB builds it, from
 * the filter's plain equality fields and then the update.
 */
function insertForUpsert(modelName: string, filter: Doc, update: Doc): Doc {
  const row: Doc = { _id: new mongoose.Types.ObjectId() };
  for (const [key, value] of Object.entries(filter ?? {})) {
    const plain =
      value === null ||
      typeof value !== 'object' ||
      value instanceof Date ||
      isObjectId(value);
    if (!key.startsWith('$') && plain) setPath(row, key, clone(value));
  }
  applyUpdate(row, update, true);
  if (!row.createdAt) row.createdAt = row.updatedAt;
  rowsOf(modelName).push(row);
  return row;
}

// ── Queries ─────────────────────────────────────────────────────────────────

type Op = 'find' | 'findOne' | 'count' | 'distinct';

class MemoryQuery implements PromiseLike<any> {
  private asLean = false;
  private sortSpec: Doc | null = null;
  private limitN: number | null = null;
  private skipN = 0;
  private readonly shown = new Set<string>();

  constructor(
    private readonly model: any,
    private readonly op: Op,
    private readonly filter: Doc,
    private readonly field?: string,
  ) {}

  select(spec?: unknown): this {
    for (const path of plusPaths(spec)) this.shown.add(path);
    return this;
  }
  populate(): this {
    return this;
  }
  session(): this {
    return this;
  }
  hint(): this {
    return this;
  }
  collation(): this {
    return this;
  }
  maxTimeMS(): this {
    return this;
  }
  setOptions(): this {
    return this;
  }
  lean(): this {
    this.asLean = true;
    return this;
  }
  sort(spec: Doc | string): this {
    this.sortSpec =
      typeof spec === 'string'
        ? Object.fromEntries(
            spec
              .split(/\s+/)
              .filter(Boolean)
              .map((f) => (f.startsWith('-') ? [f.slice(1), -1] : [f, 1])),
          )
        : spec;
    return this;
  }
  limit(n: number): this {
    // As in MongoDB, a limit of 0 is no limit.
    this.limitN = n || null;
    return this;
  }
  skip(n: number): this {
    this.skipN = n;
    return this;
  }

  async exec(): Promise<any> {
    const filter = scoped(this.model, this.filter);
    let rows = rowsOf(this.model.modelName).filter((row) =>
      matches(row, filter),
    );
    if (this.op === 'count') return rows.length;
    if (this.op === 'distinct') {
      const values: any[] = [];
      for (const row of rows) {
        const raw = getPath(row, this.field as string);
        for (const v of Array.isArray(raw) ? raw : [raw]) {
          if (v !== undefined && !values.some((x) => same(x, v)))
            values.push(v);
        }
      }
      return values;
    }
    if (this.sortSpec) {
      const spec = Object.entries(this.sortSpec);
      rows = [...rows].sort((a, b) => {
        for (const [f, dir] of spec) {
          const c = cmp(getPath(a, f), getPath(b, f));
          if (c) return c * (Number(dir) < 0 ? -1 : 1);
        }
        return 0;
      });
    }
    rows = rows.slice(
      this.skipN,
      this.limitN === null ? undefined : this.skipN + this.limitN,
    );
    const out = rows.map((stored) => {
      const row = withoutHidden(this.model, clone(stored), this.shown);
      return this.asLean ? row : this.model.hydrate(row);
    });
    return this.op === 'findOne' ? (out[0] ?? null) : out;
  }

  then<R1 = any, R2 = never>(
    onfulfilled?: ((value: any) => R1 | PromiseLike<R1>) | null,
    onrejected?: ((reason: any) => R2 | PromiseLike<R2>) | null,
  ): Promise<R1 | R2> {
    return this.exec().then(onfulfilled, onrejected);
  }

  catch<R = never>(
    onrejected?: ((reason: any) => R | PromiseLike<R>) | null,
  ): Promise<any> {
    return this.exec().catch(onrejected);
  }
}

/** A result that is awaitable and also answers `.lean()`/`.select()` like a query. */
function settled(value: () => Promise<any>): any {
  const promise = {
    then: (a: any, b: any) => value().then(a, b),
    catch: (b: any) => value().catch(b),
  } as any;
  for (const m of ['lean', 'select', 'populate', 'session', 'exec']) {
    promise[m] = m === 'exec' ? () => value() : () => promise;
  }
  return promise;
}

/** `settled` for one document: `select` and `lean` decide what comes back. */
function settledDoc(model: any, value: () => Promise<Doc | null>, asLean = false): any {
  const shown = new Set<string>();
  let lean = asLean;
  const query = settled(async () => {
    const row = await value();
    if (!row) return null;
    withoutHidden(model, row, shown);
    return lean ? row : model.hydrate(row);
  });
  query.select = (spec: unknown) => {
    for (const path of plusPaths(spec)) shown.add(path);
    return query;
  };
  query.lean = () => {
    lean = true;
    return query;
  };
  return query;
}

// ── Installation ────────────────────────────────────────────────────────────

let installed = false;

export function installMemoryModels(): void {
  if (installed) return;
  installed = true;
  const Model: any = mongoose.Model;

  (mongoose as any).startSession = async () => ({
    withTransaction: async () => {
      throw Object.assign(
        new Error(
          'Transaction numbers are only allowed on a replica set member or mongos',
        ),
        { code: 20 },
      );
    },
    endSession: async () => undefined,
  });

  Model.find = function (filter: Doc = {}) {
    return new MemoryQuery(this, 'find', filter);
  };
  Model.findOne = function (filter: Doc = {}) {
    return new MemoryQuery(this, 'findOne', filter);
  };
  Model.findById = function (id: unknown) {
    return new MemoryQuery(this, 'findOne', { _id: id });
  };
  Model.countDocuments = function (filter: Doc = {}) {
    return new MemoryQuery(this, 'count', filter);
  };
  Model.distinct = function (field: string, filter: Doc = {}) {
    return new MemoryQuery(this, 'distinct', filter, field);
  };
  Model.exists = function (filter: Doc = {}) {
    return settled(async () => {
      const own = scoped(this, filter);
      const row = rowsOf(this.modelName).find((r) => matches(r, own));
      return row ? { _id: row._id } : null;
    });
  };

  Model.findOneAndUpdate = function (
    filter: Doc,
    update: Doc,
    options: Doc = {},
  ) {
    const after = options.new || options.returnDocument === 'after';
    return settledDoc(
      this,
      async () => {
        const own = scoped(this, filter);
        const row = rowsOf(this.modelName).find((r) => matches(r, own));
        if (!row) {
          if (!options.upsert) return null;
          const inserted = insertForUpsert(this.modelName, filter, update);
          return after ? clone(inserted) : null;
        }
        const before = clone(row);
        applyUpdate(row, update);
        return after ? clone(row) : before;
      },
      options.lean,
    );
  };
  Model.findByIdAndUpdate = function (
    id: unknown,
    update: Doc,
    options: Doc = {},
  ) {
    return this.findOneAndUpdate({ _id: id }, update, options);
  };
  Model.findOneAndDelete = function (filter: Doc) {
    return settledDoc(this, async () => {
      const own = scoped(this, filter);
      const rows = rowsOf(this.modelName);
      const i = rows.findIndex((r) => matches(r, own));
      return i < 0 ? null : rows.splice(i, 1)[0];
    });
  };
  Model.findByIdAndDelete = function (id: unknown) {
    return this.findOneAndDelete({ _id: id });
  };

  const updateWhere = (many: boolean) =>
    function (this: any, filter: Doc, update: Doc, options: Doc = {}) {
      return settled(async () => {
        const own = scoped(this, filter);
        const hits = rowsOf(this.modelName).filter((r) => matches(r, own));
        const targets = many ? hits : hits.slice(0, 1);
        for (const row of targets) applyUpdate(row, update);
        if (!targets.length && options.upsert) {
          const inserted = insertForUpsert(this.modelName, filter, update);
          return {
            acknowledged: true,
            matchedCount: 0,
            modifiedCount: 0,
            upsertedCount: 1,
            upsertedId: inserted._id,
          };
        }
        return {
          acknowledged: true,
          matchedCount: targets.length,
          modifiedCount: targets.length,
        };
      });
    };
  Model.updateMany = updateWhere(true);
  Model.updateOne = updateWhere(false);

  const deleteWhere = (many: boolean) =>
    function (this: any, filter: Doc = {}) {
      return settled(async () => {
        const own = scoped(this, filter);
        const rows = rowsOf(this.modelName);
        const keep: Doc[] = [];
        let deleted = 0;
        for (const row of rows) {
          if ((many || deleted === 0) && matches(row, own)) deleted++;
          else keep.push(row);
        }
        rows.splice(0, rows.length, ...keep);
        return { acknowledged: true, deletedCount: deleted };
      });
    };
  Model.deleteMany = deleteWhere(true);
  Model.deleteOne = deleteWhere(false);

  Model.insertMany = async function (docs: Doc[]) {
    const saved = [];
    for (const d of docs) {
      const doc = new this(d);
      await doc.save();
      saved.push(doc);
    }
    return saved;
  };
  Model.create = async function (input: Doc | Doc[]) {
    if (Array.isArray(input)) return this.insertMany(input);
    const doc = new this(input);
    await doc.save();
    return doc;
  };
  Model.aggregate = function () {
    throw new Error('memoryModels: aggregate is not supported');
  };
  Model.bulkWrite = function () {
    throw new Error('memoryModels: bulkWrite is not supported');
  };

  // A save validates against the real schema (running its pre('validate')
  // hooks) and then replaces the stored row with the document's state.
  Model.prototype.save = async function () {
    await this.validate();
    const now = new Date();
    if (this.schema.path('createdAt') && !this.get('createdAt'))
      this.set('createdAt', now);
    if (this.schema.path('updatedAt')) this.set('updatedAt', now);
    const row = this.toObject({
      depopulate: true,
      virtuals: false,
      getters: false,
    });
    const rows = rowsOf((this.constructor as any).modelName);
    const i = rows.findIndex((r) => same(r._id, row._id));
    // The one index every collection has: a second insert of an `_id` fails.
    if (i >= 0 && this.isNew)
      throw Object.assign(new Error('E11000 duplicate key error'), { code: 11000 });
    if (i >= 0) {
      // MongoDB is only sent what changed: a path this document was read
      // without stays as it was stored.
      for (const path of hiddenPaths(this.constructor))
        if (getPath(row, path) === undefined && getPath(rows[i], path) !== undefined && !this.isModified(path))
          setPath(row, path, getPath(rows[i], path));
      rows[i] = row;
    } else rows.push(row);
    this.isNew = false;
    return this;
  };
  Model.prototype.deleteOne = async function () {
    const rows = rowsOf((this.constructor as any).modelName);
    const i = rows.findIndex((r) => same(r._id, this._id));
    if (i >= 0) rows.splice(i, 1);
    return { acknowledged: true, deletedCount: i >= 0 ? 1 : 0 };
  };
}

/** Put rows straight into a model's collection (no validation), with ObjectIds filled in. */
export function seed(modelName: string, docs: Doc[]): Doc[] {
  const rows = rowsOf(modelName);
  const added = docs.map((d) => ({
    _id: new mongoose.Types.ObjectId(),
    ...clone(d),
  }));
  rows.push(...added);
  return added;
}

/** A copy of a model's collection. */
export function rowsIn(modelName: string): Doc[] {
  return rowsOf(modelName).map(clone);
}

export function reset(): void {
  store.clear();
}

/** Empty one model's collection. */
export function emptyRows(modelName: string): void {
  rowsOf(modelName).length = 0;
}

/**
 * A MongoDB DRIVER collection over plain rows — the subset a maintenance
 * script uses (find/toArray with an inclusion projection, countDocuments,
 * updateOne/updateMany, deleteMany, insertOne) — so a script's writes can be
 * tested on a machine with no database. Same evaluator as the models above.
 */
export function memoryCollection(rows: Doc[] = []) {
  const project = (row: Doc, projection?: Doc): Doc => {
    const fields = Object.entries(projection ?? {}).filter(([, on]) => on);
    if (!fields.length) return clone(row);
    const out: Doc = { _id: row._id };
    for (const [field] of fields)
      if (field in row) out[field] = clone(row[field]);
    return out;
  };
  const update = (many: boolean) => async (filter: Doc, change: Doc) => {
    const hits = rows.filter((r) => matches(r, filter));
    const targets = many ? hits : hits.slice(0, 1);
    for (const row of targets) applyUpdate(row, change);
    return {
      acknowledged: true,
      matchedCount: targets.length,
      modifiedCount: targets.length,
    };
  };
  return {
    rows,
    find(filter: Doc = {}, options: { projection?: Doc } = {}) {
      return {
        toArray: async () =>
          rows
            .filter((r) => matches(r, filter))
            .map((r) => project(r, options.projection)),
      };
    },
    countDocuments: async (filter: Doc = {}) =>
      rows.filter((r) => matches(r, filter)).length,
    updateOne: update(false),
    updateMany: update(true),
    async deleteMany(filter: Doc = {}) {
      const keep = rows.filter((r) => !matches(r, filter));
      const deletedCount = rows.length - keep.length;
      rows.splice(0, rows.length, ...keep);
      return { acknowledged: true, deletedCount };
    },
    async insertOne(doc: Doc) {
      const row = { _id: new mongoose.Types.ObjectId(), ...clone(doc) };
      rows.push(row);
      return { acknowledged: true, insertedId: row._id };
    },
  };
}
