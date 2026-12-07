import bcrypt from 'bcryptjs'; import 'dotenv/config'; import { pool, query } from '../src/db.js';
const localAdminDefaults = process.env.DATABASE_URL ? {} : { email: 'admin@example.com', password: 'Admin123!' };
const [
  full_name = 'Super Admin',
  email = process.env.SETUP_ADMIN_EMAIL || localAdminDefaults.email,
  password = process.env.SETUP_ADMIN_PASSWORD || localAdminDefaults.password
] = process.argv.slice(2);
try {
  if (!email || !password) throw new Error('Provide the admin email and password as arguments or setup environment variables.');
  const hash=await bcrypt.hash(password,12);
  const existing=await query('SELECT id FROM employees WHERE LOWER(email)=LOWER(?)',[email]);
  if(existing.length) {
    await query('UPDATE employees SET full_name=?, password_hash=?, role=?, is_active=TRUE WHERE LOWER(email)=LOWER(?)',[full_name,hash,'super_admin',email]);
  } else {
    await query('INSERT INTO employees (full_name,email,password_hash,role) VALUES (?,?,?,?)',[full_name,email,hash,'super_admin']);
  }
  console.log(`Super admin ready: ${email}`);
} catch(e){ console.error(e.message); process.exitCode=1; } finally { await pool.end(); }
