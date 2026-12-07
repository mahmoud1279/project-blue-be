import jwt from 'jsonwebtoken';

export function signUser(user) { return jwt.sign({ id: user.id, role: user.role, department_id: user.department_id }, process.env.JWT_SECRET, { expiresIn: '8h' }); }
export function requireAuth(req, res, next) {
  try { const token = (req.headers.authorization || '').replace('Bearer ', ''); req.user = jwt.verify(token, process.env.JWT_SECRET); next(); }
  catch { res.status(401).json({ message: 'Please log in again.' }); }
}
export const allow = (...roles) => (req, res, next) => roles.includes(req.user.role) ? next() : res.status(403).json({ message: 'You do not have permission for this action.' });
