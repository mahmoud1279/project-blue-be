import express from 'express';
import cors from 'cors';
import bcrypt from 'bcryptjs';
import 'dotenv/config';
import { isDuplicateEntry, pool, query } from './db.js';
import { allow, requireAuth, signUser } from './auth.js';
import passwords from './passwords.js';
import tickets from './tickets.js';
import { ensureTicketEvents } from './ticket-events.js';

const app = express(); app.use(cors({ origin: process.env.CLIENT_URL || 'http://localhost:5173' })); app.use(express.json());
const safeUser = (u) => ({ id:u.id, full_name:u.full_name, email:u.email, role:u.role, department_id:u.department_id, department_name:u.department_name, is_active:u.is_active });

app.use('/api/account', passwords);
app.use('/api', tickets);

app.get('/api/health', (_, res) => res.json({ ok:true, ticketHistory:true }));
app.post('/api/auth/login', async (req,res) => { try {
  const [user] = await query('SELECT e.*, d.name department_name FROM employees e LEFT JOIN departments d ON d.id=e.department_id WHERE LOWER(e.email)=LOWER(?) AND e.is_active=TRUE',[req.body.email]);
  if (!user || !(await bcrypt.compare(req.body.password || '', user.password_hash))) return res.status(401).json({message:'Invalid email or password.'});
  res.json({ token:signUser(user), user:safeUser(user) });
} catch(e){ res.status(500).json({message:e.message}); } });
app.get('/api/auth/me', requireAuth, async (req,res) => { const [u]=await query('SELECT e.*, d.name department_name FROM employees e LEFT JOIN departments d ON d.id=e.department_id WHERE e.id=?',[req.user.id]); res.json({user:safeUser(u)}); });

app.get('/api/options', requireAuth, async (_,res) => res.json({ departments:await query('SELECT * FROM departments ORDER BY name'), priorities:await query('SELECT * FROM priorities ORDER BY level'), types:await query('SELECT * FROM ticket_types ORDER BY name'), statuses:await query('SELECT * FROM statuses ORDER BY id') }));
app.post('/api/tickets', requireAuth, allow('employee'), async (req,res) => { try { const {title,description,priority_id,type_id}=req.body; const department_id=req.body.department_id||req.user.department_id; if(!title||!description||!department_id||!priority_id||!type_id) return res.status(400).json({message:'Please complete all ticket fields.'}); const [department]=await query('SELECT id FROM departments WHERE id=?',[department_id]); if(!department) return res.status(400).json({message:'Selected department does not exist.'}); const [pending]=await query("SELECT id FROM statuses WHERE name='Pending'"); const number=`TKT-${Date.now().toString().slice(-8)}`; await query('INSERT INTO tickets (ticket_number,title,description,created_by,department_id,priority_id,type_id,status_id) VALUES (?,?,?,?,?,?,?,?)',[number,title,description,req.user.id,department_id,priority_id,type_id,pending.id]); res.status(201).json({message:'Ticket created for the selected department.'}); } catch(e){res.status(500).json({message:e.message});} });

app.get('/api/employees', requireAuth, allow('department_head','super_admin'), async (req,res) => { const w=req.user.role==='super_admin'?'':' AND e.department_id=?'; res.json(await query(`SELECT e.id,e.full_name,e.email,e.role,e.department_id,e.is_active,d.name department_name FROM employees e LEFT JOIN departments d ON d.id=e.department_id WHERE e.role<>'super_admin'${w} ORDER BY e.full_name`,req.user.role==='super_admin'?[]:[req.user.department_id])); });
app.post('/api/employees', requireAuth, allow('super_admin','department_head'), async (req,res) => { try { const {full_name,email,password}=req.body; const role=req.user.role==='department_head'?'employee':(req.body.role||'employee'); const department_id=req.user.role==='department_head'?req.user.department_id:req.body.department_id; if(!full_name||!email||!password||!department_id) return res.status(400).json({message:'Name, email, password, and department are required.'}); if(!['employee','department_head'].includes(role)) return res.status(400).json({message:'Invalid role.'}); const hash=await bcrypt.hash(password,12); await query('INSERT INTO employees (full_name,email,password_hash,role,department_id) VALUES (?,?,?,?,?)',[full_name,email,hash,role,department_id]); res.status(201).json({message:'Employee created.'}); } catch(e){res.status(400).json({message:isDuplicateEntry(e)?'Email is already in use.':e.message});} });
app.post('/api/options/priorities', requireAuth, allow('super_admin'), async (req,res) => { try { const {name,level}=req.body; if(!name||!level) return res.status(400).json({message:'Priority name and level are required.'}); await query('INSERT INTO priorities (name,level) VALUES (?,?)',[name,level]); res.status(201).json({message:'Priority added.'}); } catch(e){res.status(400).json({message:isDuplicateEntry(e)?'Priority name or level already exists.':e.message});} });
app.post('/api/options/types', requireAuth, allow('super_admin'), async (req,res) => { try { if(!req.body.name) return res.status(400).json({message:'Type name is required.'}); await query('INSERT INTO ticket_types (name) VALUES (?)',[req.body.name]); res.status(201).json({message:'Ticket type added.'}); } catch(e){res.status(400).json({message:isDuplicateEntry(e)?'Ticket type already exists.':e.message});} });
app.patch('/api/employees/:id', requireAuth, allow('super_admin','department_head'), async (req,res) => { const [old]=await query('SELECT * FROM employees WHERE id=?',[req.params.id]); if(!old || (req.user.role==='department_head'&&old.department_id!==req.user.department_id)) return res.status(404).json({message:'Employee not found.'}); if(req.user.role==='department_head' && old.role!=='employee') return res.status(403).json({message:'Department heads can manage employees only.'}); const fields=[]; const vals=[]; if(req.body.full_name){fields.push('full_name=?');vals.push(req.body.full_name)} if(req.body.is_active!==undefined){fields.push('is_active=?');vals.push(req.body.is_active)} if(req.body.password!==undefined)return res.status(403).json({message:'Password changes must be completed by the account owner.'}); if(fields.length){vals.push(req.params.id);await query(`UPDATE employees SET ${fields.join(',')} WHERE id=?`,vals)} res.json({message:'Employee updated.'}); });
app.get('/api/dashboard', requireAuth, async (req,res) => { const w=req.user.role==='super_admin'?'':' WHERE department_id=?'; const p=req.user.role==='super_admin'?[]:[req.user.department_id]; const [tickets]=await query(`SELECT COUNT(*) count FROM tickets${w}`,p); const [pending]=await query(`SELECT COUNT(*) count FROM tickets WHERE status_id=(SELECT id FROM statuses WHERE name='Pending')${req.user.role==='super_admin'?'':' AND department_id=?'}`,p); const [employees]=await query(`SELECT COUNT(*) count FROM employees WHERE role<>'super_admin'${req.user.role==='super_admin'?'':' AND department_id=?'}`,p); res.json({tickets:Number(tickets.count),pending:Number(pending.count),employees:Number(employees.count)}); });

const port = process.env.PORT || 4000;
try {
  await ensureTicketEvents();
  app.listen(port, () => console.log(`API running on http://localhost:${port}`));
} catch (error) {
  console.error('Could not prepare the ticket history database table:', error.code || error.message);
  await pool.end();
  process.exitCode = 1;
}
