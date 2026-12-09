import { Router } from 'express';
import { allow, requireAuth } from './auth.js';
import { query, transaction } from './db.js';

const router = Router();
const managers = allow('department_head', 'super_admin');
const employees = allow('employee');
const notificationKinds = "('assigned', 'claimed', 'handed_off')";

const ticketView = `
  SELECT t.id, t.ticket_number, t.title, t.description, t.created_by,
         t.department_id, t.priority_id, t.type_id, t.status_id, t.accepted_at,
         t.created_at, t.updated_at, d.name department_name, p.name priority_name,
         ty.name type_name, s.color status_color,
         CASE WHEN s.name='Accepted' THEN 'Assigned' ELSE s.name END status_name,
         creator.full_name creator_name, assignee.id assigned_to, assignee.full_name assignee_name
  FROM tickets t
  JOIN departments d ON d.id=t.department_id
  JOIN priorities p ON p.id=t.priority_id
  JOIN ticket_types ty ON ty.id=t.type_id
  JOIN statuses s ON s.id=t.status_id
  JOIN employees creator ON creator.id=t.created_by
  LEFT JOIN employees assignee ON assignee.id=t.assigned_to AND assignee.role='employee'
`;

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function handle(work) {
  return async (req, res) => {
    try {
      res.json(await work(req));
    } catch (error) {
      if (error instanceof RequestError) {
        return res.status(error.status).json({ message: error.message });
      }
      console.error('Ticket request failed:', error.code || error.message);
      res.status(500).json({ message: 'The ticket request could not be completed.' });
    }
  };
}

function validId(value, message = 'Invalid ID.') {
  const id = Number(value);
  if (!['string', 'number'].includes(typeof value) || !Number.isInteger(id) || id < 1 || id > 2147483647) {
    throw new RequestError(400, message);
  }
  return id;
}

function ticketScope(user) {
  if (user.role === 'super_admin') return ['1=1', []];
  if (user.role === 'department_head') return ['t.department_id=?', [user.department_id]];
  return ['(t.department_id=? OR t.created_by=?)', [user.department_id, user.id]];
}

function actionsFor(ticket, user) {
  const actions = [];
  const status = ticket.status_name;
  const hasAssignee = ticket.assigned_to !== null;

  if (user.role === 'employee') {
    if (ticket.department_id !== user.department_id) return actions;
    if (status === 'Assigned' && !hasAssignee) actions.push('claim');
    if (ticket.assigned_to === user.id) {
      if (status === 'Assigned') actions.push('start');
      if (status === 'In Progress') actions.push('handoff', 'resolve');
    }
    return actions;
  }

  if (status === 'Pending') actions.push('approve');
  if (!hasAssignee && ['Pending', 'Assigned', 'In Progress'].includes(status)) actions.push('assign');
  if (status === 'In Progress') actions.push('resolve');
  if (['Pending', 'Assigned', 'In Progress'].includes(status)) actions.push('reject');
  if (['Resolved', 'Rejected'].includes(status)) actions.push('reopen');
  return actions;
}

function initialHistory(ticket) {
  const history = [{
    id: 'created',
    kind: 'created',
    actor_name: ticket.creator_name,
    status_name: 'Pending',
    created_at: ticket.created_at
  }];
  if (ticket.status_name !== 'Pending' || ticket.assigned_to !== null) {
    history.push({
      id: 'previous',
      kind: 'previous',
      assignee_name: ticket.assignee_name,
      status_name: ticket.status_name,
      created_at: ticket.updated_at
    });
  }
  return history;
}

router.get('/tickets', requireAuth, handle(async ({ user }) => {
  const [scope, params] = ticketScope(user);
  return query(`${ticketView} WHERE ${scope} ORDER BY t.created_at DESC, t.id DESC`, params);
}));

router.get('/tickets/:id', requireAuth, handle(async ({ params, user }) => {
  const id = validId(params.id);
  const [scope, scopeParams] = ticketScope(user);
  const [ticket] = await query(`${ticketView} WHERE t.id=? AND ${scope}`, [id, ...scopeParams]);
  if (!ticket) throw new RequestError(404, 'Ticket not found.');

  const actions = actionsFor(ticket, user);
  const [events, teammates] = await Promise.all([
    query(`
      SELECT ev.id, ev.kind, ev.status_name, ev.created_at, actor.full_name actor_name,
             assignee.full_name assignee_name
      FROM ticket_events ev
      LEFT JOIN employees actor ON actor.id=ev.actor_id
      LEFT JOIN employees assignee ON assignee.id=ev.assignee_id
      WHERE ev.ticket_id=? ORDER BY ev.id
    `, [id]),
    actions.includes('assign') || actions.includes('handoff')
      ? query(`
          SELECT id, full_name FROM employees
          WHERE department_id=? AND role='employee' AND is_active=TRUE AND id<>?
          ORDER BY full_name, id
        `, [ticket.department_id, user.id])
      : []
  ]);

  const initial = initialHistory(ticket);
  return { ticket, history: events.length ? [initial[0], ...events] : initial, actions, teammates };
}));

function changeTicket(req, update) {
  const id = validId(req.params.id);
  return transaction(async run => {
    const [locked] = await run('SELECT id FROM tickets WHERE id=? FOR UPDATE', [id]);
    if (!locked) throw new RequestError(404, 'Ticket not found.');
    const [ticket] = await run(`${ticketView} WHERE t.id=?`, [id]);
    if (req.user.role !== 'super_admin' && ticket.department_id !== req.user.department_id) {
      throw new RequestError(404, 'Ticket not found in your department.');
    }
    return update(run, ticket, actionsFor(ticket, req.user));
  });
}

function requireAction(actions, action, message) {
  if (!actions.includes(action)) throw new RequestError(409, message);
}

async function saveChange(run, ticket, actor, kind, status, assignee = ticket.assigned_to) {
  const [statusRow] = await run('SELECT id FROM statuses WHERE name=?', [status]);
  const [, previous] = initialHistory(ticket);
  if (previous) {
    const [event] = await run('SELECT id FROM ticket_events WHERE ticket_id=? LIMIT 1', [ticket.id]);
    if (!event) {
      await run(`
        INSERT INTO ticket_events (ticket_id, kind, assignee_id, status_name, created_at)
        VALUES (?, 'previous', ?, ?, ?)
      `, [ticket.id, ticket.assigned_to, previous.status_name, previous.created_at]);
    }
  }

  await run(`
    UPDATE tickets SET status_id=?, assigned_to=?,
      accepted_at=CASE WHEN ?='Pending' THEN NULL
                       WHEN ?='Assigned' THEN COALESCE(accepted_at, CURRENT_TIMESTAMP)
                       ELSE accepted_at END
    WHERE id=?
  `, [statusRow.id, assignee, status, status, ticket.id]);
  await run(`
    INSERT INTO ticket_events (ticket_id, kind, actor_id, assignee_id, status_name)
    VALUES (?, ?, ?, ?, ?)
  `, [ticket.id, kind, actor.id, assignee, status]);
}

const managerStatusActions = new Map([
  ['Pending', ['reopen', 'reopened']],
  ['Assigned', ['approve', 'approved']],
  ['Rejected', ['reject', 'rejected']]
]);

router.patch('/tickets/:id/status', requireAuth, handle(req => changeTicket(req, async (run, ticket, actions) => {
  const status = req.body.status === 'Accepted' ? 'Assigned' : req.body.status;
  if (req.user.role !== 'employee' && status === ticket.status_name) {
    return { message: 'Ticket status is already up to date.' };
  }
  const transition = status === 'In Progress' ? ['start', 'started']
    : status === 'Resolved' ? ['resolve', 'resolved']
    : managerStatusActions.get(status);
  if (!transition) throw new RequestError(400, 'Unknown status.');

  const [action, kind] = transition;
  requireAction(actions, action, 'This status change is unavailable. Check the current ticket status and assignee.');
  const assignee = ['Pending', 'Rejected'].includes(status) ? null : ticket.assigned_to;
  await saveChange(run, ticket, req.user, kind, status, assignee);
  return { message: `Ticket ${kind}.` };
})));

router.patch('/tickets/:id/claim', requireAuth, employees, handle(req => changeTicket(req, async (run, ticket, actions) => {
  requireAction(actions, 'claim', 'This ticket is no longer available to take.');
  await saveChange(run, ticket, req.user, 'claimed', 'Assigned', req.user.id);
  return { message: 'Ticket assigned to you.' };
})));

async function assignTo(req, action, kind) {
  const assignee = validId(req.body.employee_id, 'Select an employee.');
  if (assignee === req.user.id) throw new RequestError(400, 'Select another employee.');

  return changeTicket(req, async (run, ticket, actions) => {
    requireAction(actions, action, 'This ticket can no longer be assigned from its current state.');
    const [employee] = await run(`
      SELECT id FROM employees WHERE id=? AND department_id=? AND role='employee' AND is_active=TRUE
      FOR UPDATE
    `, [assignee, ticket.department_id]);
    if (!employee) throw new RequestError(400, 'Select an active employee in this department.');

    await saveChange(run, ticket, req.user, kind, 'Assigned', assignee);
    return { message: kind === 'assigned' ? 'Ticket assigned.' : 'Ticket handed off.' };
  });
}

router.patch('/tickets/:id/assign', requireAuth, managers, handle(req => assignTo(req, 'assign', 'assigned')));
router.patch('/tickets/:id/handoff', requireAuth, employees, handle(req => assignTo(req, 'handoff', 'handed_off')));

router.get('/notifications', requireAuth, handle(({ user }) => query(`
  SELECT ev.id, ev.ticket_id, ev.kind, ev.created_at, ev.read_at,
         t.ticket_number, t.title, actor.full_name actor_name
  FROM ticket_events ev JOIN tickets t ON t.id=ev.ticket_id
  LEFT JOIN employees actor ON actor.id=ev.actor_id
  WHERE ev.assignee_id=? AND ev.kind IN ${notificationKinds}
  ORDER BY ev.id DESC
`, [user.id])));

router.patch('/notifications/:id/read', requireAuth, handle(async ({ user, params }) => {
  const id = validId(params.id);
  await query(`
    UPDATE ticket_events SET read_at=COALESCE(read_at, CURRENT_TIMESTAMP)
    WHERE id=? AND assignee_id=? AND kind IN ${notificationKinds}
  `, [id, user.id]);
  return { message: 'Notification marked as read.' };
}));

export default router;
