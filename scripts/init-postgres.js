import { readFile } from 'node:fs/promises';
import { pool } from '../src/db.js';

try {
  if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL to initialize PostgreSQL.');
  const schema = await readFile(new URL('../schema.postgres.sql', import.meta.url), 'utf8');
  await pool.query(schema);
  console.log('Project Blue PostgreSQL schema is ready.');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
