import mysql from 'mysql2/promise';
import pg from 'pg';
import 'dotenv/config';

const databaseUrl = process.env.DATABASE_URL;

function createPostgresPool(connectionString) {
  const url = new URL(connectionString);
  const localDatabase = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  url.searchParams.delete('sslmode');
  const postgresPool = new pg.Pool({
    connectionString: url.toString(),
    ssl: localDatabase ? false : { rejectUnauthorized: true, ca: process.env.DATABASE_SSL_CA },
    max: 5,
    connectionTimeoutMillis: 10000,
    onConnect: client => client.query('SET search_path TO project_blue')
  });
  postgresPool.on('error', error => console.error('Idle PostgreSQL connection failed:', error.code));
  return postgresPool;
}

export const pool = databaseUrl ? createPostgresPool(databaseUrl) : mysql.createPool({
  host: process.env.DB_HOST || 'localhost', port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'root', password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'helpdesk', waitForConnections: true, connectionLimit: 10,
  ssl: process.env.DB_SSL === 'true' ? { minVersion: 'TLSv1.2', rejectUnauthorized: true, verifyIdentity: true } : undefined
});

async function runQuery(connection, sql, params = []) {
  if (databaseUrl) {
    let index = 0;
    const statement = sql.replace(/\?/g, () => `$${++index}`);
    const { command, rows, rowCount } = await connection.query(statement, params);
    return command === 'SELECT' ? rows : { affectedRows: rowCount };
  }
  const [rows] = await connection.execute(sql, params);
  return rows;
}

export const query = (sql, params) => runQuery(pool, sql, params);

export async function transaction(work) {
  const connection = await (databaseUrl ? pool.connect() : pool.getConnection());
  let rollbackFailure;
  try {
    await connection.query('BEGIN');
    const result = await work((sql, params) => runQuery(connection, sql, params));
    await connection.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await connection.query('ROLLBACK');
    } catch (rollbackError) {
      rollbackFailure = rollbackError;
    }
    throw error;
  } finally {
    if (databaseUrl) connection.release(rollbackFailure);
    else if (rollbackFailure) connection.destroy();
    else connection.release();
  }
}

export function isDuplicateEntry(error) {
  return error.code === 'ER_DUP_ENTRY' || error.code === '23505';
}
