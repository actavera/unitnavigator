'use strict';
// Staff side of online credit applications. Applications hold date of birth,
// address, employment and income, so they follow the customer identity tier:
// viewing needs paperwork_manage, credit_pull, or deals_manage; turning one
// into a customer and deal needs deals_manage.
const router = require('express').Router();
const db = require('../database');
const { requireAuth, requirePermission, hasPermission } = require('../middleware/auth');
const apps = require('../services/creditApplications');

function canView(req, res, next) {
  if (['paperwork_manage', 'credit_pull', 'deals_manage'].some(p => hasPermission(req.user, p))) return next();
  res.status(403).json({ error: 'You do not have access to credit applications' });
}

function send(res, fn, status = 200) {
  try { res.status(status).json(fn()); } catch (err) {
    if (err instanceof apps.CreditAppError) return res.status(err.statusCode).json({ error: err.message });
    console.error('Credit application request failed:', err.message);
    res.status(500).json({ error: 'Something went wrong' });
  }
}

router.get('/', requireAuth, canView, (req, res) => {
  const status = ['new', 'reviewed', 'converted'].includes(req.query.status) ? req.query.status : null;
  send(res, () => ({ applications: apps.list(db, { dealershipId: req.user.dealership_id, status }), new_count: apps.countNew(db, req.user.dealership_id) }));
});

// Opening an application marks it reviewed.
router.get('/:id', requireAuth, canView, (req, res) => {
  send(res, () => ({ application: apps.markReviewed(db, { dealershipId: req.user.dealership_id, id: req.params.id, actorId: req.user.id }) }));
});

router.post('/:id/convert', ...requirePermission('deals_manage'), (req, res) => {
  send(res, () => apps.convert(db, { dealershipId: req.user.dealership_id, id: req.params.id, actorId: req.user.id, dealType: req.body?.deal_type }), 201);
});

router.delete('/:id', requireAuth, canView, (req, res) => {
  send(res, () => { apps.remove(db, { dealershipId: req.user.dealership_id, id: req.params.id }); return { ok: true }; });
});

module.exports = router;
