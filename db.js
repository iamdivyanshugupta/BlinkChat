const { createClient } = require('@libsql/client');

const TURSO_DATABASE_URL = process.env.TURSO_DATABASE_URL;
const TURSO_AUTH_TOKEN = process.env.TURSO_AUTH_TOKEN;

const isTurso = Boolean(TURSO_DATABASE_URL);
const dbUrl = isTurso ? TURSO_DATABASE_URL : 'file:messages.db';

const client = createClient(
  isTurso
    ? { url: dbUrl, authToken: TURSO_AUTH_TOKEN }
    : { url: dbUrl }
);

function getDbMode() {
  return isTurso ? 'turso' : 'local-sqlite';
}

async function initDb() {
  await client.execute(`
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sender TEXT,
      recipient TEXT,
      msg TEXT,
      timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
      read INTEGER DEFAULT 0
    )
  `);

  // Safe migration for older DBs missing `read`
  try {
    await client.execute(`ALTER TABLE messages ADD COLUMN read INTEGER DEFAULT 0`);
  } catch (err) {
    if (!String(err?.message || '').toLowerCase().includes('duplicate column')) {
      console.error('Migration error (messages.read):', err.message);
    }
  }

  await client.execute(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE,
      password TEXT,
      last_seen DATETIME
    )
  `);

  // Safe migration for older DBs missing `last_seen`
  try {
    await client.execute(`ALTER TABLE users ADD COLUMN last_seen DATETIME`);
  } catch (err) {
    if (!String(err?.message || '').toLowerCase().includes('duplicate column')) {
      console.error('Migration error (users.last_seen):', err.message);
    }
  }

  console.log(`Database ready (${getDbMode()})`);
}

async function execute(sql, args = []) {
  return client.execute({ sql, args });
}

async function queryAll(sql, args = []) {
  const result = await client.execute({ sql, args });
  return result.rows.map((row) => {
    const obj = {};
    for (const col of result.columns) {
      const value = row[col];
      obj[col] = typeof value === 'bigint' ? Number(value) : value;
    }
    return obj;
  });
}

async function queryOne(sql, args = []) {
  const rows = await queryAll(sql, args);
  return rows[0] || null;
}

async function run(sql, args = []) {
  const result = await client.execute({ sql, args });
  return {
    changes: Number(result.rowsAffected || 0),
    lastID: result.lastInsertRowid !== undefined ? Number(result.lastInsertRowid) : null
  };
}

module.exports = {
  getDbMode,
  initDb,
  execute,
  queryAll,
  queryOne,
  run
};
