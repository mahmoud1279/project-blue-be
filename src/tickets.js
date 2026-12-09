import { Router } from 'express';
import { allow, requireAuth } from './auth.js';
import { query, transaction } from './db.js';

const router = Router();
const employees = allow('employee');
const notificationKinds = "('assigned', 'claimed', 'handed_off', 'transfer_requested', 'transfer_accepted', 'transfer_declined')";
const transferBoundaryKinds = [
  'transfer_requested', 'transfer_accepted', 'transfer_declined',
  'assigned', 'claimed', 'handed_off', 'resolved', 'rejected', 'reopened'
];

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

function canTransfer(ticket) {
  return ticket.assigned_to !== null && ['Assigned', 'In Progress'].includes(ticket.status_name);
}

function pendingTransfer(ticket, event) {
  return canTransfer(ticket) && event?.kind === 'transfer_requested' && event.assignee_id === ticket.assigned_to
    ? event
    : null;
}

function actionsFor(ticket, user, transfer) {
  const actions = [];
  const status = ticket.status_name;
  const hasAssignee = ticket.assigned_to !== null;

  if (user.role === 'employee') {
    if (ticket.department_id !== user.department_id) return actions;
    const canTake = ticket.created_by !== user.id;
    if (status === 'Assigned' && !hasAssignee && canTake) actions.push('claim');
    if (ticket.assigned_to === user.id) {
      if (status === 'Assigned') actions.push('start');
      if (status === 'In Progress') {
        actions.push('resolve');
        if (!transfer) actions.push('handoff');
      }
      if (transfer) actions.push('respond_transfer');
    } else if (canTake && canTransfer(ticket) && !transfer) {
      actions.push('request_transfer');
    }
    return actions;
  }

  if (status === 'Pending') actions.push('approve');
  if (user.role === 'super_admin' && !hasAssignee && ['Pending', 'Assigned', 'In Progress'].includes(status)) {
    actions.push('assign');
  }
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

  const events = await query(`
    SELECT ev.id, ev.kind, ev.status_name, ev.created_at, ev.assignee_id, actor.full_name actor_name,
           assignee.full_name assignee_name
    FROM ticket_events ev
    LEFT JOIN employees actor ON actor.id=ev.actor_id
    LEFT JOIN employees assignee ON assignee.id=ev.assignee_id
    WHERE ev.ticket_id=? ORDER BY ev.id
  `, [id]);
  const transfer = pendingTransfer(ticket, events.findLast(event => transferBoundaryKinds.includes(event.kind)));
  const actions = actionsFor(ticket, user, transfer);
  const teammates = actions.includes('assign') || actions.includes('handoff')
    ? await query(`
        SELECT id, full_name FROM employees
        WHERE department_id=? AND role='employee' AND is_active=TRUE AND id NOT IN (?, ?)
        ORDER BY full_name, id
      `, [ticket.department_id, user.id, ticket.created_by])
    : [];

  const initial = initialHistory(ticket);
  return {
    ticket,
    history: events.length ? [initial[0], ...events] : initial,
    actions,
    teammates,
    transfer: transfer && { id: transfer.id, requester_name: transfer.actor_name }
  };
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
    let transfer = null;
    if (req.user.role === 'employee' && canTransfer(ticket)) {
      const placeholders = transferBoundaryKinds.map(() => '?').join(', ');
      const [event] = await run(`
        SELECT id, kind, actor_id, assignee_id FROM ticket_events
        WHERE ticket_id=? AND kind IN (${placeholders})
        ORDER BY id DESC LIMIT 1
      `, [id, ...transferBoundaryKinds]);
      transfer = pendingTransfer(ticket, event);
    }
    return update(run, ticket, actionsFor(ticket, req.user, transfer), transfer);
  });
}

function requireAction(actions, action, message) {
  if (!actions.includes(action)) throw new RequestError(409, message);
}

function requireDifferentCreator(ticket, employeeId) {
  if (ticket.created_by === employeeId) {
    throw new RequestError(403, 'The employee who created this ticket cannot take it.');
  }
}

async function saveEvent(run, ticket, actor, kind, status, assignee) {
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
    INSERT INTO ticket_events (ticket_id, kind, actor_id, assignee_id, status_name)
    VALUES (?, ?, ?, ?, ?)
  `, [ticket.id, kind, actor.id, assignee, status]);
}

async function saveChange(run, ticket, actor, kind, status, assignee = ticket.assigned_to) {
  const [statusRow] = await run('SELECT id FROM statuses WHERE name=?', [status]);
  await run(`
    UPDATE tickets SET status_id=?, assigned_to=?,
      accepted_at=CASE WHEN ?='Pending' THEN NULL
                       WHEN ?='Assigned' THEN COALESCE(accepted_at, CURRENT_TIMESTAMP)
                       ELSE accepted_at END
    WHERE id=?
  `, [statusRow.id, assignee, status, status, ticket.id]);
  await saveEvent(run, ticket, actor, kind, status, assignee);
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
  const assignee = ['approve', 'reopen', 'reject'].includes(action) ? null : ticket.assigned_to;
  await saveChange(run, ticket, req.user, kind, status, assignee);
  if (action === 'approve') return { message: 'Ticket accepted and ready for the department to take.' };
  return { message: `Ticket ${kind}.` };
})));

router.patch('/tickets/:id/claim', requireAuth, employees, handle(req => changeTicket(req, async (run, ticket, actions) => {
  requireDifferentCreator(ticket, req.user.id);
  requireAction(actions, 'claim', 'This ticket is no longer available to take.');
  await saveChange(run, ticket, req.user, 'claimed', 'Assigned', req.user.id);
  return { message: 'Ticket assigned to you.' };
})));

async function requireActiveEmployee(run, id, department, message) {
  const [employee] = await run(`
    SELECT id FROM employees WHERE id=? AND department_id=? AND role='employee' AND is_active=TRUE
    FOR UPDATE
  `, [id, department]);
  if (!employee) throw new RequestError(400, message);
}

async function assignTo(req, action, kind) {
  const assignee = validId(req.body.employee_id, 'Select an employee.');
  if (assignee === req.user.id) throw new RequestError(400, 'Select another employee.');

  return changeTicket(req, async (run, ticket, actions) => {
    requireAction(actions, action, 'This ticket can no longer be assigned from its current state.');
    requireDifferentCreator(ticket, assignee);
    await requireActiveEmployee(run, assignee, ticket.department_id, 'Select an active employee in this department.');

    await saveChange(run, ticket, req.user, kind, 'Assigned', assignee);
    return { message: kind === 'assigned' ? 'Ticket assigned.' : 'Ticket handed off.' };
  });
}

router.patch('/tickets/:id/assign', requireAuth, allow('super_admin'), handle(req => assignTo(req, 'assign', 'assigned')));
router.patch('/tickets/:id/handoff', requireAuth, employees, handle(req => assignTo(req, 'handoff', 'handed_off')));

router.post('/tickets/:id/transfer-requests', requireAuth, employees, handle(req => changeTicket(req, async (run, ticket, actions) => {
  requireDifferentCreator(ticket, req.user.id);
  requireAction(actions, 'request_transfer', 'This ticket is unavailable for a new takeover request.');
  if (ticket.assigned_to !== validId(req.body.assignee_id)) {
    throw new RequestError(409, 'The assignee changed. Check the ticket before requesting a takeover.');
  }
  await requireActiveEmployee(run, req.user.id, ticket.department_id, 'Only active employees can request a takeover.');
  await saveEvent(run, ticket, req.user, 'transfer_requested', ticket.status_name, ticket.assigned_to);
  return { message: 'Takeover request sent to the current assignee.' };
})));

router.patch('/tickets/:id/transfer-requests/:requestId', requireAuth, employees, handle(req => {
  const requestId = validId(req.params.requestId);
  const decision = req.body.decision;
  if (!['accept', 'decline'].includes(decision)) throw new RequestError(400, 'Choose whether to accept or decline.');

  return changeTicket(req, async (run, ticket, actions, transfer) => {
    requireAction(actions, 'respond_transfer', 'Only the current assignee can respond to a pending takeover request.');
    if (transfer.id !== requestId) throw new RequestError(409, 'This takeover request is no longer pending.');

    if (decision === 'decline') {
      await saveEvent(run, ticket, req.user, 'transfer_declined', ticket.status_name, transfer.actor_id);
      return { message: 'Takeover request declined.' };
    }
    if (ticket.created_by === transfer.actor_id) {
      throw new RequestError(409, 'The requester created this ticket. You can decline the request.');
    }
    await requireActiveEmployee(run, transfer.actor_id, ticket.department_id, 'The requester is no longer eligible to take this ticket. You can decline the request.');
    await saveChange(run, ticket, req.user, 'transfer_accepted', 'Assigned', transfer.actor_id);
    return { message: 'Takeover accepted. The new assignee can start work.' };
  });
}));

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
