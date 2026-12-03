// ===================================================================
// Techlight - Local SQLite storage for Mongoose
// MongoDB ছাড়া হোস্টিং এর ভেতরে একটি SQLite ফাইলে ডাটা রাখার ব্যবস্থা
// ===================================================================
//
// The business code keeps using Mongoose models exactly as before.
// Only the lowest layer changes: instead of talking to a MongoDB server,
// Mongoose talks to the small Db / Collection classes below, which keep
// every collection as a table of EJSON documents inside one SQLite file.
// Queries, updates and aggregations run through `mingo`, a JavaScript
// implementation of the MongoDB query language.
//
// Data types (ObjectId, Date, numbers) are preserved by storing documents
// as EJSON. Unique indexes declared in the Mongoose schemas are enforced
// here and raise the same E11000 error MongoDB would.
// ===================================================================

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-var-requires */
import fs from 'fs';
import path from 'path';
import { EventEmitter } from 'events';
import mongoose from 'mongoose';
import { BSON, MongoServerError } from 'mongodb';

const { DatabaseSync } = require('node:sqlite');
require('mingo/init/system');
const mingo = require('mingo');
const { update: mingoUpdate } = require('mingo/updater');
const mingoCore = require('mingo/core');

// MongoDB aggregation treats a missing field and `null` as different values
// in $eq / $ne expressions (mingo treats them as equal), so match MongoDB.
const baseExprEq = mingoCore.getOperator('expression', '$eq', { useGlobalContext: true });
const baseExprNe = mingoCore.getOperator('expression', '$ne', { useGlobalContext: true });
const exprArgs = (obj: any, expr: any, options: any) => mingoCore.computeValue(obj, expr, null, options) as any[];
const AGG_OPTIONS: any = {
  useGlobalContext: true,
  context: mingoCore.Context.init({
    expression: {
      $eq: (obj: any, expr: any, options: any) => {
        const [a, b] = exprArgs(obj, expr, options);
        if ((a === undefined) !== (b === undefined)) return false;
        return baseExprEq(obj, expr, options);
      },
      $ne: (obj: any, expr: any, options: any) => {
        const [a, b] = exprArgs(obj, expr, options);
        if ((a === undefined) !== (b === undefined)) return true;
        return baseExprNe(obj, expr, options);
      },
    },
  }),
};

const { EJSON, ObjectId } = BSON;

// ---------------------------------------------------------------
// Value conversion: ObjectIds become tagged strings for the engine,
// so equality, $in, sorting and grouping behave like MongoDB.
// ---------------------------------------------------------------
const OID = '\u0000oid:';

const isObjectId = (v: any): boolean =>
  v != null && typeof v === 'object' && (v._bsontype === 'ObjectId' || v._bsontype === 'ObjectID');

const isPlainObject = (v: any): boolean => {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

function toEngine(v: any): any {
  if (v === null || v === undefined) return v;
  if (isObjectId(v)) return OID + v.toHexString();
  if (v instanceof Date || v instanceof RegExp) return v;
  if (Array.isArray(v)) return v.map(toEngine);
  if (typeof v === 'object') {
    if (typeof v.toBSON === 'function' && !isPlainObject(v)) return toEngine(v.toBSON());
    if (!isPlainObject(v)) return v;
    const out: any = {};
    for (const k of Object.keys(v)) {
      if (v[k] !== undefined) out[k] = toEngine(v[k]);
    }
    return out;
  }
  return v;
}

function fromEngine(v: any): any {
  if (v === null || v === undefined) return v;
  if (typeof v === 'string') return v.startsWith(OID) ? new ObjectId(v.slice(OID.length)) : v;
  if (v instanceof Date) return new Date(v.getTime());
  if (v instanceof RegExp) return v;
  if (Array.isArray(v)) return v.map(fromEngine);
  if (isPlainObject(v)) {
    const out: any = {};
    for (const k of Object.keys(v)) out[k] = fromEngine(v[k]);
    return out;
  }
  return v;
}

const clone = (v: any): any => {
  if (v === null || typeof v !== 'object') return v;
  if (v instanceof Date) return new Date(v.getTime());
  if (v instanceof RegExp) return v;
  if (Array.isArray(v)) return v.map(clone);
  if (!isPlainObject(v)) return v;
  const out: any = {};
  for (const k of Object.keys(v)) out[k] = clone(v[k]);
  return out;
};

const keyOf = (engineId: any): string =>
  typeof engineId === 'string' ? engineId : 'j:' + JSON.stringify(engineId);

/** Row key as stored in SQLite: same as keyOf, minus NUL bytes. */
const sqlKey = (key: string): string => key.replace(/\u0000/g, '');

const serialize = (engineDoc: any): string => EJSON.stringify(fromEngine(engineDoc), { relaxed: true });
const deserialize = (text: string): any => toEngine(EJSON.parse(text, { relaxed: true }));

const getPath = (doc: any, p: string): any =>
  p.split('.').reduce((acc: any, part: string) => {
    if (acc == null) return undefined;
    if (Array.isArray(acc) && !/^\d+$/.test(part)) return acc.map((x: any) => (x == null ? undefined : x[part]));
    return acc[part];
  }, doc);

const sameValue = (a: any, b: any): boolean => {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  return JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);
};

const hasOperators = (u: any) => u && typeof u === 'object' && Object.keys(u).some((k) => k.startsWith('$'));

const stripFunctions = (args: any[]) => args.filter((a) => typeof a !== 'function');

// ---------------------------------------------------------------
// Simple cursor (enough for Mongoose: toArray / next / async iterate)
// ---------------------------------------------------------------
class ArrayCursor {
  private i = 0;
  constructor(private producer: () => any[], private items: any[] | null = null) {}
  private all() {
    if (this.items === null) this.items = this.producer();
    return this.items;
  }
  async toArray() {
    const all = this.all();
    const rest = all.slice(this.i);
    this.i = all.length;
    return rest;
  }
  async next() {
    const all = this.all();
    return this.i < all.length ? all[this.i++] : null;
  }
  async hasNext() {
    return this.i < this.all().length;
  }
  async forEach(fn: (d: any) => any) {
    for (const d of await this.toArray()) await fn(d);
  }
  async close() {
    /* nothing to release */
  }
  [Symbol.asyncIterator]() {
    return {
      next: async () => {
        const value = await this.next();
        return value === null ? { done: true, value: undefined } : { done: false, value };
      },
    };
  }
}

// ---------------------------------------------------------------
// Database (one SQLite file)
// ---------------------------------------------------------------
type IndexSpec = { name: string; key: Record<string, any>; unique?: boolean; sparse?: boolean; partialFilterExpression?: any };

export class LocalDb {
  sqlite: any;
  databaseName: string;
  private collections = new Map<string, LocalCollection>();
  private cache = new Map<string, Map<string, any>>();
  private dataVersion = -1;
  indexes = new Map<string, IndexSpec[]>();

  constructor(filePath: string, name: string) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    this.sqlite = new DatabaseSync(filePath);
    this.sqlite.exec('PRAGMA busy_timeout = 10000');
    // Switching a new file to WAL can report "locked" while another process
    // does the same, without waiting on busy_timeout: retry for a while.
    for (let tries = 0; ; tries++) {
      try {
        this.sqlite.exec('PRAGMA journal_mode = WAL');
        break;
      } catch (e: any) {
        if (tries >= 100 || !/locked|busy/i.test(String(e?.message))) throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
    }
    this.sqlite.exec('PRAGMA synchronous = NORMAL');
    this.databaseName = name;
  }

  static table(name: string) {
    return '"c_' + name.replace(/"/g, '') + '"';
  }

  ensureTable(name: string) {
    this.sqlite.exec(`CREATE TABLE IF NOT EXISTS ${LocalDb.table(name)} (id TEXT PRIMARY KEY, doc TEXT NOT NULL)`);
  }

  /** Drop cached documents when another process has written to the file. */
  private checkVersion() {
    const v = this.sqlite.prepare('PRAGMA data_version').get().data_version;
    if (v !== this.dataVersion) {
      this.cache.clear();
      this.dataVersion = v;
    }
  }

  /** All documents of a collection (engine form, cached, do not mutate). */
  docs(name: string): Map<string, any> {
    this.checkVersion();
    let m = this.cache.get(name);
    if (!m) {
      this.ensureTable(name);
      m = new Map();
      // Some Node versions cut TEXT at a NUL byte, so the key is rebuilt from
      // the document itself and the SQL id column never holds a NUL.
      // Older rows were saved with a leading NUL (ObjectId tag); strip it byte-wise.
      this.sqlite.exec(
        `UPDATE ${LocalDb.table(name)} SET id = CAST(substr(CAST(id AS BLOB), 2) AS TEXT) ` +
          `WHERE substr(CAST(id AS BLOB), 1, 1) = x'00'`,
      );
      const rows = this.sqlite.prepare(`SELECT doc FROM ${LocalDb.table(name)} ORDER BY rowid`).all();
      for (const r of rows) {
        const doc = deserialize(r.doc);
        m.set(keyOf(doc._id), doc);
      }
      this.cache.set(name, m);
    }
    return m;
  }

  /** Run a write inside an exclusive SQLite transaction. */
  write<T>(fn: () => T): T {
    this.sqlite.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.sqlite.exec('COMMIT');
      return out;
    } catch (e) {
      try {
        this.sqlite.exec('ROLLBACK');
      } catch {
        /* already rolled back */
      }
      this.cache.clear();
      throw e;
    }
  }

  putRow(name: string, key: string, doc: any, isNew: boolean) {
    const t = LocalDb.table(name);
    if (isNew) this.sqlite.prepare(`INSERT INTO ${t} (id, doc) VALUES (?, ?)`).run(sqlKey(key), serialize(doc));
    else this.sqlite.prepare(`UPDATE ${t} SET doc = ? WHERE id = ?`).run(serialize(doc), sqlKey(key));
    this.docs(name).set(key, doc);
  }

  deleteRow(name: string, key: string) {
    this.sqlite.prepare(`DELETE FROM ${LocalDb.table(name)} WHERE id = ?`).run(sqlKey(key));
    this.docs(name).delete(key);
  }

  collection(name: string): LocalCollection {
    let c = this.collections.get(name);
    if (!c) {
      c = new LocalCollection(this, name);
      this.collections.set(name, c);
    }
    return c;
  }

  async createCollection(name: string) {
    this.ensureTable(name);
    return this.collection(name);
  }

  listCollections(filter: any = {}) {
    const rows = this.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'c\\_%' ESCAPE '\\'").all();
    const list = rows.map((r: any) => ({ name: r.name.slice(2), type: 'collection' }));
    const out = filter && filter.name ? list.filter((c: any) => c.name === filter.name) : list;
    return new ArrayCursor(() => out);
  }

  async dropCollection(name: string) {
    this.sqlite.exec(`DROP TABLE IF EXISTS ${LocalDb.table(name)}`);
    this.cache.delete(name);
    return true;
  }

  async command(cmd: any) {
    if (cmd && cmd.ping) return { ok: 1 };
    return { ok: 1 };
  }

  admin() {
    return { ping: async () => ({ ok: 1 }), command: async () => ({ ok: 1 }) };
  }
}

// ---------------------------------------------------------------
// Collection (the subset of the MongoDB driver API Mongoose uses)
// ---------------------------------------------------------------
export class LocalCollection {
  collectionName: string;
  constructor(private db: LocalDb, public name: string) {
    this.collectionName = name;
  }

  get namespace() {
    return `${this.db.databaseName}.${this.name}`;
  }

  // ---------- helpers ----------
  private all(): any[] {
    return Array.from(this.db.docs(this.name).values());
  }

  private match(filter: any): any[] {
    const f = toEngine(filter || {});
    const q = new mingo.Query(f);
    return this.all().filter((d) => q.test(d));
  }

  private select(filter: any, options: any = {}): any[] {
    let docs = this.match(filter);
    const sort = normalizeSort(options.sort);
    if (sort && Object.keys(sort).length) {
      docs = mingo.find(docs, {}).sort(sort).all();
    }
    if (options.skip) docs = docs.slice(options.skip);
    if (options.limit) docs = docs.slice(0, options.limit);
    return docs;
  }

  private project(docs: any[], projection: any): any[] {
    if (!projection || !Object.keys(projection).length) return docs;
    return mingo.find(docs, {}, toEngine(projection)).all();
  }

  private checkUnique(doc: any, selfKey: string | null) {
    const specs = this.db.indexes.get(this.name) || [];
    for (const spec of specs) {
      if (!spec.unique) continue;
      const fields = Object.keys(spec.key);
      if (fields.length === 1 && fields[0] === '_id') continue;
      if (spec.partialFilterExpression && !new mingo.Query(toEngine(spec.partialFilterExpression)).test(doc)) continue;
      const vals = fields.map((f) => getPath(doc, f));
      if (spec.sparse && vals.every((v) => v === undefined)) continue;
      for (const [k, other] of this.db.docs(this.name)) {
        if (k === selfKey) continue;
        if (spec.partialFilterExpression && !new mingo.Query(toEngine(spec.partialFilterExpression)).test(other)) continue;
        const ovals = fields.map((f) => getPath(other, f));
        if (spec.sparse && ovals.every((v) => v === undefined)) continue;
        if (fields.every((_, i) => sameValue(vals[i], ovals[i]))) {
          const keyValue: any = {};
          fields.forEach((f, i) => (keyValue[f] = fromEngine(vals[i])));
          throw new MongoServerError({
            message: `E11000 duplicate key error collection: ${this.namespace} index: ${spec.name} dup key: ${JSON.stringify(keyValue)}`,
            code: 11000,
            keyPattern: spec.key,
            keyValue,
          } as any);
        }
      }
    }
  }

  private insertEngine(doc: any) {
    if (doc._id === undefined) doc._id = toEngine(new ObjectId());
    const key = keyOf(doc._id);
    if (this.db.docs(this.name).has(key)) {
      throw new MongoServerError({
        message: `E11000 duplicate key error collection: ${this.namespace} index: _id_ dup key: { _id: ${JSON.stringify(fromEngine(doc._id))} }`,
        code: 11000,
        keyPattern: { _id: 1 },
        keyValue: { _id: fromEngine(doc._id) },
      } as any);
    }
    this.checkUnique(doc, null);
    this.db.putRow(this.name, key, doc, true);
    return doc;
  }

  /** Apply an update document to a copy of `doc`. */
  private applyUpdate(doc: any, update: any, options: any, isInsert: boolean): any {
    const next = clone(doc);
    if (Array.isArray(update)) {
      // Aggregation-pipeline style update
      const out = new mingo.Aggregator(toEngine(update), AGG_OPTIONS).run([next]);
      return out[0] || next;
    }
    const u = toEngine(update || {});
    if (!hasOperators(u)) {
      const replaced = clone(u);
      replaced._id = next._id;
      return replaced;
    }
    for (const op of Object.keys(u)) {
      if (op === '$setOnInsert') {
        if (isInsert) mingoUpdate(next, { $set: u[op] }, options.arrayFilters);
        continue;
      }
      mingoUpdate(next, { [op]: u[op] }, toEngine(options.arrayFilters));
    }
    if (doc._id !== undefined) next._id = doc._id;
    return next;
  }

  private seedFromFilter(filter: any): any {
    const seed: any = {};
    const f = toEngine(filter || {});
    const walk = (obj: any) => {
      for (const k of Object.keys(obj)) {
        const v = obj[k];
        if (k === '$and' && Array.isArray(v)) v.forEach(walk);
        else if (k.startsWith('$')) continue;
        else if (v && typeof v === 'object' && !(v instanceof Date) && !(v instanceof RegExp) && !Array.isArray(v)) {
          if ('$eq' in v) mingoUpdate(seed, { $set: { [k]: v.$eq } });
          else if (!hasOperators(v)) mingoUpdate(seed, { $set: { [k]: v } });
        } else if (!(v instanceof RegExp)) mingoUpdate(seed, { $set: { [k]: v } });
      }
    };
    walk(f);
    return seed;
  }

  private updateInternal(filter: any, update: any, options: any, multi: boolean) {
    return this.db.write(() => {
      let targets = this.match(filter);
      if (!multi) {
        const sort = normalizeSort(options.sort);
        if (sort) targets = mingo.find(targets, {}).sort(sort).all();
        targets = targets.slice(0, 1);
      }
      if (targets.length === 0 && options.upsert) {
        const seed = this.seedFromFilter(filter);
        const created = this.applyUpdate(seed, update, options, true);
        if (created._id === undefined) created._id = seed._id !== undefined ? seed._id : toEngine(new ObjectId());
        this.insertEngine(created);
        return { matched: 0, modified: 0, upsertedId: created._id, before: null, after: created };
      }
      let modified = 0;
      let before: any = null;
      let after: any = null;
      for (const doc of targets) {
        const key = keyOf(doc._id);
        const next = this.applyUpdate(doc, update, options, false);
        if (serialize(next) !== serialize(doc)) {
          this.checkUnique(next, key);
          this.db.putRow(this.name, key, next, false);
          modified++;
        }
        before = before || doc;
        after = next;
      }
      return { matched: targets.length, modified, upsertedId: null, before, after };
    });
  }

  private deleteInternal(filter: any, options: any, multi: boolean) {
    return this.db.write(() => {
      let targets = this.match(filter);
      if (!multi) {
        const sort = normalizeSort(options.sort);
        if (sort) targets = mingo.find(targets, {}).sort(sort).all();
        targets = targets.slice(0, 1);
      }
      for (const doc of targets) this.db.deleteRow(this.name, keyOf(doc._id));
      return targets;
    });
  }

  private modifyResult(value: any, options: any, meta: any) {
    const projected = value ? fromEngine(this.project([value], options.projection)[0]) : null;
    if (options.includeResultMetadata) return { value: projected, ok: 1, lastErrorObject: meta };
    return projected;
  }

  // ---------- reads ----------
  find(...args: any[]) {
    const [filter, options = {}] = stripFunctions(args);
    return new ArrayCursor(() => this.project(this.select(filter, options), options.projection).map(fromEngine));
  }

  async findOne(...args: any[]) {
    const [filter, options = {}] = stripFunctions(args);
    const docs = this.select(filter, { ...options, limit: 1 });
    return docs.length ? fromEngine(this.project(docs, options.projection)[0]) : null;
  }

  async countDocuments(...args: any[]) {
    const [filter, options = {}] = stripFunctions(args);
    return this.select(filter, { skip: options.skip, limit: options.limit }).length;
  }

  async estimatedDocumentCount() {
    return this.db.docs(this.name).size;
  }

  async distinct(...args: any[]) {
    const [field, filter] = stripFunctions(args);
    const seen = new Map<string, any>();
    for (const d of this.match(filter)) {
      const v = getPath(d, field);
      for (const item of Array.isArray(v) ? v : [v]) {
        if (item === undefined) continue;
        seen.set(JSON.stringify(item), item);
      }
    }
    return Array.from(seen.values()).map(fromEngine);
  }

  aggregate(...args: any[]) {
    const [pipeline = [], options = {}] = stripFunctions(args);
    return new ArrayCursor(() => {
      const agg = new mingo.Aggregator(toEngine(pipeline), {
        ...AGG_OPTIONS,
        collectionResolver: (name: string) => Array.from(this.db.docs(name).values()),
      });
      return agg.run(this.all()).map(fromEngine);
    });
  }

  // ---------- writes ----------
  async insertOne(...args: any[]) {
    const [doc] = stripFunctions(args);
    const e = toEngine(doc);
    this.db.write(() => this.insertEngine(e));
    if (doc && doc._id === undefined) doc._id = fromEngine(e._id);
    return { acknowledged: true, insertedId: fromEngine(e._id) };
  }

  async insertMany(...args: any[]) {
    const [docs = [], options = {}] = stripFunctions(args);
    const insertedIds: any = {};
    const ordered = options.ordered !== false;
    const errors: any[] = [];
    this.db.write(() => {
      docs.forEach((doc: any, i: number) => {
        const e = toEngine(doc);
        try {
          this.insertEngine(e);
          if (doc && doc._id === undefined) doc._id = fromEngine(e._id);
          insertedIds[i] = fromEngine(e._id);
        } catch (err) {
          if (ordered) throw err;
          errors.push(err);
        }
      });
    });
    if (errors.length) throw errors[0];
    return { acknowledged: true, insertedCount: Object.keys(insertedIds).length, insertedIds };
  }

  async updateOne(...args: any[]) {
    const [filter, update, options = {}] = stripFunctions(args);
    const r = this.updateInternal(filter, update, options, false);
    return updateResult(r);
  }

  async updateMany(...args: any[]) {
    const [filter, update, options = {}] = stripFunctions(args);
    const r = this.updateInternal(filter, update, options, true);
    return updateResult(r);
  }

  async replaceOne(...args: any[]) {
    const [filter, replacement, options = {}] = stripFunctions(args);
    const r = this.updateInternal(filter, replacement, options, false);
    return updateResult(r);
  }

  async findOneAndUpdate(...args: any[]) {
    const [filter, update, options = {}] = stripFunctions(args);
    const r = this.updateInternal(filter, update, options, false);
    const returnNew = options.returnDocument === 'after' || options.returnOriginal === false;
    const value = r.upsertedId != null ? (returnNew ? r.after : null) : returnNew ? r.after : r.before;
    return this.modifyResult(value, options, {
      n: r.matched || (r.upsertedId != null ? 1 : 0),
      updatedExisting: r.matched > 0,
      ...(r.upsertedId != null ? { upserted: fromEngine(r.upsertedId) } : {}),
    });
  }

  async findOneAndReplace(...args: any[]) {
    return this.findOneAndUpdate(...args);
  }

  async findOneAndDelete(...args: any[]) {
    const [filter, options = {}] = stripFunctions(args);
    const removed = this.deleteInternal(filter, options, false);
    return this.modifyResult(removed[0] || null, options, { n: removed.length });
  }

  async deleteOne(...args: any[]) {
    const [filter, options = {}] = stripFunctions(args);
    return { acknowledged: true, deletedCount: this.deleteInternal(filter, options, false).length };
  }

  async deleteMany(...args: any[]) {
    const [filter, options = {}] = stripFunctions(args);
    return { acknowledged: true, deletedCount: this.deleteInternal(filter, options, true).length };
  }

  async bulkWrite(...args: any[]) {
    const [ops = []] = stripFunctions(args);
    const res: any = {
      ok: 1,
      insertedCount: 0,
      matchedCount: 0,
      modifiedCount: 0,
      deletedCount: 0,
      upsertedCount: 0,
      insertedIds: {},
      upsertedIds: {},
    };
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      const type = Object.keys(op)[0];
      const a = op[type];
      if (type === 'insertOne') {
        const r = await this.insertOne(a.document);
        res.insertedCount++;
        res.insertedIds[i] = r.insertedId;
      } else if (type === 'updateOne' || type === 'updateMany' || type === 'replaceOne') {
        const r = this.updateInternal(a.filter, a.update || a.replacement, a, type === 'updateMany');
        res.matchedCount += r.matched;
        res.modifiedCount += r.modified;
        if (r.upsertedId != null) {
          res.upsertedCount++;
          res.upsertedIds[i] = fromEngine(r.upsertedId);
        }
      } else if (type === 'deleteOne' || type === 'deleteMany') {
        res.deletedCount += this.deleteInternal(a.filter, a, type === 'deleteMany').length;
      }
    }
    res.nInserted = res.insertedCount;
    res.nMatched = res.matchedCount;
    res.nModified = res.modifiedCount;
    res.nRemoved = res.deletedCount;
    res.nUpserted = res.upsertedCount;
    res.isOk = () => true;
    res.hasWriteErrors = () => false;
    res.getWriteErrors = () => [];
    res.getWriteErrorCount = () => 0;
    return res;
  }

  // ---------- indexes ----------
  async createIndex(...args: any[]) {
    const [keys, options = {}] = stripFunctions(args);
    const key = typeof keys === 'string' ? { [keys]: 1 } : keys;
    const name = options.name || Object.entries(key).map(([k, v]) => `${k}_${v}`).join('_');
    const list = this.db.indexes.get(this.name) || [];
    if (!list.some((s) => s.name === name)) {
      list.push({ name, key, unique: !!options.unique, sparse: !!options.sparse, partialFilterExpression: options.partialFilterExpression });
      this.db.indexes.set(this.name, list);
    }
    return name;
  }

  async createIndexes(...args: any[]) {
    const [specs = []] = stripFunctions(args);
    const names = [];
    for (const s of specs) names.push(await this.createIndex(s.key, s));
    return names;
  }

  listIndexes() {
    const list = [{ name: '_id_', key: { _id: 1 }, v: 2 }, ...(this.db.indexes.get(this.name) || []).map((s) => ({ v: 2, ...s }))];
    return new ArrayCursor(() => list);
  }

  async indexes() {
    return this.listIndexes().toArray();
  }

  async indexExists(names: string | string[]) {
    const list = (this.db.indexes.get(this.name) || []).map((s) => s.name);
    return ([] as string[]).concat(names).every((n) => list.includes(n));
  }

  async dropIndex(name: string) {
    const list = (this.db.indexes.get(this.name) || []).filter((s) => s.name !== name);
    this.db.indexes.set(this.name, list);
    return { ok: 1 };
  }

  async dropIndexes() {
    this.db.indexes.set(this.name, []);
    return true;
  }

  async drop() {
    return this.db.dropCollection(this.name);
  }

  watch() {
    throw new Error('Change streams are not supported by the local database');
  }
}

function normalizeSort(sort: any): any {
  if (!sort) return null;
  if (sort instanceof Map) return Object.fromEntries(sort);
  if (Array.isArray(sort)) {
    const out: any = {};
    for (const s of sort) {
      if (Array.isArray(s)) out[s[0]] = s[1];
      else if (typeof s === 'string') out[s] = 1;
    }
    return out;
  }
  const out: any = {};
  for (const [k, v] of Object.entries(sort)) {
    out[k] = v === 'asc' || v === 'ascending' ? 1 : v === 'desc' || v === 'descending' ? -1 : Number(v);
  }
  return out;
}

function updateResult(r: any) {
  return {
    acknowledged: true,
    matchedCount: r.matched,
    modifiedCount: r.modified,
    upsertedCount: r.upsertedId != null ? 1 : 0,
    upsertedId: r.upsertedId != null ? fromEngine(r.upsertedId) : null,
  };
}

// ---------------------------------------------------------------
// Client + connection wiring
// ---------------------------------------------------------------
class LocalClient extends EventEmitter {
  private dbs = new Map<string, LocalDb>();
  constructor(private filePath: string, private defaultName: string) {
    super();
  }
  db(name?: string) {
    const n = name || this.defaultName;
    let d = this.dbs.get(n);
    if (!d) {
      d = new LocalDb(this.filePath, n);
      this.dbs.set(n, d);
    }
    return d;
  }
  async close() {
    for (const d of this.dbs.values()) d.sqlite.close();
  }
}

let opened: LocalDb | null = null;

/** Point Mongoose's default connection at the local SQLite file. */
export function connectLocalDb(filePath: string, dbName = 'techlight'): LocalDb {
  if (opened) return opened;
  const conn: any = mongoose.connection;
  const client = new LocalClient(filePath, dbName);
  const db = client.db(dbName);
  conn.client = client;
  conn.db = db;
  conn.name = dbName;
  conn.host = 'local-sqlite';
  conn.onOpen();
  opened = db;
  return db;
}

/** Open a standalone LocalDb (used by the import script). */
export function openLocalDb(filePath: string, dbName = 'techlight'): LocalDb {
  return new LocalDb(filePath, dbName);
}
