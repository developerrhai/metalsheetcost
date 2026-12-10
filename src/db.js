// Records that make the app better with use: drawings read, quotes saved, corrections.
const Database = require('better-sqlite3');
const fs = require('node:fs');
const path = require('node:path');

const parse = (s) => (s ? JSON.parse(s) : null);

function openStore(dataDir) {
  const drawings = path.join(dataDir, 'drawings');
  fs.mkdirSync(drawings, { recursive: true });
  const db = new Database(path.join(dataDir, 'app.db'));
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS readings (
      file_hash TEXT PRIMARY KEY, mime TEXT NOT NULL, file_name TEXT, ai_json TEXT, model TEXT, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      file_hash TEXT, part_name TEXT, customer TEXT, note TEXT, status TEXT NOT NULL,
      verified INTEGER NOT NULL, actual_price REAL, part_json TEXT NOT NULL, quote_json TEXT NOT NULL, ai_json TEXT
    );
    CREATE TABLE IF NOT EXISTS vectors (file_hash TEXT PRIMARY KEY, vector TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS ai_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL, file_hash TEXT NOT NULL, model TEXT,
      answer_json TEXT NOT NULL, context_json TEXT, usage_json TEXT
    );
    CREATE TABLE IF NOT EXISTS sheets (
      id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      file_hash TEXT, part_number TEXT, customer TEXT, input_json TEXT NOT NULL, total REAL NOT NULL
    );
  `);

  const toJob = (row) => row && {
    id: row.id,
    number: `RT-${row.created_at.slice(0, 4)}-${String(row.id).padStart(4, '0')}`,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    fileHash: row.file_hash,
    partName: row.part_name,
    customer: row.customer,
    note: row.note,
    status: row.status,
    verified: Boolean(row.verified),
    actualPrice: row.actual_price,
    part: parse(row.part_json),
    quote: parse(row.quote_json),
    ai: parse(row.ai_json),
  };

  const columns = (job) => ({
    file_hash: job.fileHash ?? null,
    part_name: job.partName,
    customer: job.customer,
    note: job.note,
    status: job.status,
    verified: job.verified ? 1 : 0,
    actual_price: job.actualPrice ?? null,
    part_json: JSON.stringify(job.part),
    quote_json: JSON.stringify(job.quote),
    ai_json: job.ai ? JSON.stringify(job.ai) : null,
  });

  return {
    saveFile(hash, bytes) {
      fs.writeFileSync(path.join(drawings, hash), bytes);
    },
    filePath: (hash) => path.join(drawings, hash),
    reading(hash) {
      const row = db.prepare('SELECT * FROM readings WHERE file_hash = ?').get(hash);
      return row && { mime: row.mime, fileName: row.file_name, ai: parse(row.ai_json), model: row.model };
    },
    saveReading({ hash, mime, fileName, ai, model }) {
      db.prepare(`INSERT OR REPLACE INTO readings (file_hash, mime, file_name, ai_json, model, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`).run(hash, mime, fileName, ai ? JSON.stringify(ai) : null, model ?? null, new Date().toISOString());
    },
    vector: (hash) => parse(db.prepare('SELECT vector FROM vectors WHERE file_hash = ?').get(hash)?.vector),
    saveVector(hash, vector) {
      db.prepare('INSERT OR REPLACE INTO vectors (file_hash, vector) VALUES (?, ?)').run(hash, JSON.stringify(vector));
    },
    // Every raw AI answer is kept, never overwritten
    logAnswer({ hash, model, answer, context, usage }) {
      db.prepare('INSERT INTO ai_log (created_at, file_hash, model, answer_json, context_json, usage_json) VALUES (?, ?, ?, ?, ?, ?)')
        .run(new Date().toISOString(), hash, model ?? null, JSON.stringify(answer), JSON.stringify(context), usage ? JSON.stringify(usage) : null);
    },
    answers: (hash) => db.prepare('SELECT * FROM ai_log WHERE file_hash = ? ORDER BY id').all(hash),
    jobs: () => db.prepare('SELECT * FROM jobs ORDER BY updated_at DESC, id DESC').all().map(toJob),
    job: (id) => toJob(db.prepare('SELECT * FROM jobs WHERE id = ?').get(id)),
    verifiedJobFor: (hash) => toJob(db.prepare(
      'SELECT * FROM jobs WHERE file_hash = ? AND verified = 1 ORDER BY updated_at DESC, id DESC').get(hash)),
    insertJob(job) {
      const now = new Date().toISOString();
      const data = { created_at: now, updated_at: now, ...columns(job) };
      const keys = Object.keys(data);
      const result = db.prepare(`INSERT INTO jobs (${keys.join(', ')}) VALUES (${keys.map((k) => '@' + k).join(', ')})`).run(data);
      return this.job(result.lastInsertRowid);
    },
    updateJob(id, job) {
      const data = { updated_at: new Date().toISOString(), ...columns(job) };
      const sets = Object.keys(data).map((k) => `${k} = @${k}`).join(', ');
      db.prepare(`UPDATE jobs SET ${sets} WHERE id = @id`).run({ ...data, id });
      return this.job(id);
    },
    sheets: () => db.prepare('SELECT id, created_at, updated_at, part_number, customer, total FROM sheets ORDER BY updated_at DESC, id DESC').all(),
    // Past cost sheets, newest first, used to fill in new ones
    sheetHistory: () => db.prepare('SELECT input_json FROM sheets ORDER BY updated_at DESC, id DESC LIMIT 300').all().map((r) => parse(r.input_json)),
    sheet(id) {
      const row = db.prepare('SELECT * FROM sheets WHERE id = ?').get(id);
      return row && { id: row.id, createdAt: row.created_at, updatedAt: row.updated_at, fileHash: row.file_hash, total: row.total, ...parse(row.input_json) };
    },
    saveSheet(id, { fileHash, partNumber, customer, total, input }) {
      const now = new Date().toISOString();
      const json = JSON.stringify(input);
      if (id) {
        const changed = db.prepare('UPDATE sheets SET updated_at = ?, file_hash = ?, part_number = ?, customer = ?, input_json = ?, total = ? WHERE id = ?')
          .run(now, fileHash ?? null, partNumber, customer, json, total, id).changes;
        return changed ? this.sheet(id) : null;
      }
      const result = db.prepare('INSERT INTO sheets (created_at, updated_at, file_hash, part_number, customer, input_json, total) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(now, now, fileHash ?? null, partNumber, customer, json, total);
      return this.sheet(result.lastInsertRowid);
    },
    deleteSheet: (id) => db.prepare('DELETE FROM sheets WHERE id = ?').run(id).changes > 0,
    deleteJob: (id) => db.prepare('DELETE FROM jobs WHERE id = ?').run(id).changes > 0,
    close: () => db.close(),
  };
}

module.exports = { openStore };
