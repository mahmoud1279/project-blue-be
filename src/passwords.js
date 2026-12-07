import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { requireAuth } from './auth.js';
import { query, transaction } from './db.js';

const router = Router();

function endpoint(work) {
  return async (req, res, next) => {
    try {
      await work(req, res, next);
    } catch (error) {
      console.error('Password request failed:', error.code || error.name);
      res.status(500).json({ message: 'Unable to complete the password request.' });
    }
  };
}

router.use(requireAuth, endpoint(async (req, res, next) => {
  const [account] = await query('SELECT role FROM employees WHERE id=? AND is_active=TRUE', [req.user.id]);
  if (!account) return res.status(401).json({ message: 'Please log in again.' });
  req.isPasswordAdmin = account.role === 'super_admin';
  next();
}));

function requirePasswordAdmin(req, res, next) {
  if (!req.isPasswordAdmin) return res.status(403).json({ message: 'Only an admin can approve password changes.' });
  next();
}

router.get('/password', endpoint(async (req, res) => {
  if (req.isPasswordAdmin) return res.json({ status: 'direct' });
  const [request] = await query('SELECT status FROM password_change_requests WHERE employee_id=?', [req.user.id]);
  res.json({ status: request?.status === 'used' ? 'none' : (request?.status || 'none') });
}));

router.post('/password/request', endpoint(async (req, res) => {
  if (req.isPasswordAdmin) return res.status(400).json({ message: 'Admins can change their own password directly.' });
  const status = await transaction(async run => {
    const [account] = await run('SELECT id FROM employees WHERE id=? AND is_active=TRUE FOR UPDATE', [req.user.id]);
    if (!account) return null;
    const [request] = await run('SELECT status FROM password_change_requests WHERE employee_id=?', [account.id]);
    if (!request) {
      await run("INSERT INTO password_change_requests (employee_id, status) VALUES (?, 'pending')", [account.id]);
    } else if (request.status === 'used') {
      await run("UPDATE password_change_requests SET status='pending', requested_at=CURRENT_TIMESTAMP WHERE employee_id=?", [account.id]);
    } else {
      return request.status;
    }
    return 'pending';
  });
  if (!status) return res.status(401).json({ message: 'Please log in again.' });
  res.json({ status });
}));

router.get('/password-requests', requirePasswordAdmin, endpoint(async (_, res) => {
  const requests = await query(`
    SELECT r.employee_id, e.full_name, e.email, r.requested_at
    FROM password_change_requests r JOIN employees e ON e.id=r.employee_id
    WHERE r.status='pending' AND e.is_active=TRUE AND e.role<>'super_admin'
    ORDER BY r.requested_at, r.employee_id
  `);
  res.json(requests);
}));

router.post('/password-requests/:id/approve', requirePasswordAdmin, endpoint(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1 || id > 2147483647) {
    return res.status(400).json({ message: 'Invalid password request.' });
  }
  const { affectedRows } = await query(`
    UPDATE password_change_requests SET status='approved'
    WHERE employee_id=? AND status='pending'
    AND EXISTS (SELECT 1 FROM employees WHERE id=? AND is_active=TRUE AND role<>'super_admin')
  `, [id, id]);
  if (!affectedRows) return res.status(409).json({ message: 'This request is no longer pending.' });
  res.json({ status: 'approved' });
}));

router.post('/password', endpoint(async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (typeof currentPassword !== 'string' || !currentPassword) {
    return res.status(400).json({ message: 'Enter your current password.' });
  }
  if (typeof newPassword !== 'string' || [...newPassword].length < 8 || Buffer.byteLength(newPassword) > 72) {
    return res.status(400).json({ message: 'Use at least 8 characters and at most 72 bytes for your new password.' });
  }
  const result = await transaction(async run => {
    const [account] = await run('SELECT role, password_hash FROM employees WHERE id=? AND is_active=TRUE FOR UPDATE', [req.user.id]);
    if (!account) return [401, 'Please log in again.'];
    if (account.role !== 'super_admin') {
      const [request] = await run('SELECT status FROM password_change_requests WHERE employee_id=?', [req.user.id]);
      if (request?.status !== 'approved') return [403, 'Your password change needs admin approval.'];
    }
    if (!(await bcrypt.compare(currentPassword, account.password_hash))) return [400, 'Current password is incorrect.'];
    if (await bcrypt.compare(newPassword, account.password_hash)) return [400, 'Choose a different password.'];

    await run('UPDATE employees SET password_hash=? WHERE id=?', [await bcrypt.hash(newPassword, 12), req.user.id]);
    if (account.role !== 'super_admin') {
      await run("UPDATE password_change_requests SET status='used' WHERE employee_id=?", [req.user.id]);
    }
    return [200, 'Password updated.'];
  });
  res.status(result[0]).json({ message: result[1] });
}));

export default router;
