'use strict';
const router = require('express').Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const path = require('path');
const fs = require('fs');
const db = require('../database');
const { JWT_SECRET, parsePermissions } = require('../middleware/auth');
const { resolveUploadPath } = require('../services/uploads');
const importHistory = require('../services/importHistory');
const dealChecklist = require('../services/dealChecklist');
const reminders = require('../services/reminders');
const titleCases = require('../services/titleCases');
const usage = require('../services/usage');
const creditApplications = require('../services/creditApplications');

function signUser(user, dealership, extra = {}) {
  const permissions = parsePermissions(user.permissions, user.role, user.permissions_version);
  return jwt.sign(
    { id: user.id, name: user.name, email: user.email, role: user.role, dealership_id: user.dealership_id, permissions, ...extra },
    JWT_SECRET,
    { expiresIn: extra.demo ? '8h' : '7d' }
  );
}

function userPayload(user, dealership, extra = {}) {
  const permissions = parsePermissions(user.permissions, user.role, user.permissions_version);
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    permissions,
    dealership: dealership?.name,
    ...extra,
  };
}

function cleanupDemoDealership(dealershipId) {
  if (!dealershipId) return;
  const dealership = db.prepare('SELECT id, name FROM dealerships WHERE id = ?').get(dealershipId);
  if (!dealership || !String(dealership.name || '').startsWith('Unit Navigator Demo')) return;

  const unitPhotos = db.prepare('SELECT photos FROM units WHERE dealership_id = ?').all(dealershipId);
  unitPhotos.forEach(row => {
    let photos = [];
    try { photos = JSON.parse(row.photos || '[]'); } catch {}
    photos.forEach(url => {
      const filePath = resolveUploadPath(url);
      if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
    });
  });

  const tx = db.transaction(() => {
    // Inventory truth history and pricing comparables reference this
    // dealership's units; remove them before the units themselves.
    dealChecklist.deleteForDealership(db, dealershipId);
    reminders.deleteForDealership(db, dealershipId);
    titleCases.deleteForDealership(db, dealershipId);
    usage.deleteForDealership(db, dealershipId);
    creditApplications.deleteForDealership(db, dealershipId);
    db.prepare('DELETE FROM unit_assignments WHERE dealership_id = ?').run(dealershipId);
    db.prepare('DELETE FROM unit_dispositions WHERE dealership_id = ?').run(dealershipId);
    db.prepare('DELETE FROM platform_sold_units WHERE dealership_id = ?').run(dealershipId);
    db.prepare('DELETE FROM documents WHERE dealership_id = ?').run(dealershipId);
    db.prepare('DELETE FROM activity_logs WHERE dealership_id = ?').run(dealershipId);
    importHistory.deleteForDealership(db, dealershipId);
    db.prepare('DELETE FROM deals WHERE dealership_id = ?').run(dealershipId);
    db.prepare('DELETE FROM credit_pulls WHERE dealership_id = ?').run(dealershipId);
    db.prepare('DELETE FROM units WHERE dealership_id = ?').run(dealershipId);
    db.prepare('DELETE FROM customers WHERE dealership_id = ?').run(dealershipId);
    db.prepare('DELETE FROM users WHERE dealership_id = ?').run(dealershipId);
    db.prepare('DELETE FROM dealerships WHERE id = ?').run(dealershipId);
  });
  tx();
}

function cleanupStaleDemoDealerships() {
  const stale = db.prepare(`
    SELECT id FROM dealerships
    WHERE name LIKE 'Unit Navigator Demo %'
      AND datetime(created_at) < datetime('now', '-1 day')
    LIMIT 25
  `).all();
  stale.forEach(row => cleanupDemoDealership(row.id));
}

function seedDemoCustomers(dealershipId) {
  const rows = [
    ['Maya', 'Collins', '(801) 555-0142', 'maya@example.com', '88 Center St, Orem, UT 84057', 'D1234567'],
    ['Robert', 'Hayes', '(385) 555-0177', 'robert@example.com', '14 State St, Provo, UT 84601', 'D7654321'],
    ['Lena', 'Torres', '(801) 555-0194', 'lena@example.com', '205 Main St, Pleasant Grove, UT 84062', 'P9876543'],
  ];
  const stmt = db.prepare(`
    INSERT INTO customers (dealership_id, first_name, last_name, phone, email, address, id_number)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  rows.forEach(row => stmt.run(dealershipId, ...row));
}

// Per-account failed-login limit (the per-IP limit is in server.js).
const DUMMY_HASH = bcrypt.hashSync('unit-navigator-timing-equalizer', 10);
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES = 8;
const failures = new Map();
function emailLimited(email) {
  if (process.env.NODE_ENV === 'test' && process.env.UNITNAV_TEST_RATE_LIMITS !== '1') return false;
  const f = failures.get(email);
  if (!f) return false;
  if (f.reset <= Date.now()) { failures.delete(email); return false; }
  return f.count >= MAX_FAILURES;
}
function recordFailure(email) {
  const now = Date.now();
  const f = failures.get(email);
  if (!f || f.reset <= now) failures.set(email, { count: 1, reset: now + FAILURE_WINDOW_MS });
  else f.count += 1;
}

router.post('/login', (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'Email and password required' });

  const normalized = String(email).toLowerCase().trim();
  if (emailLimited(normalized)) return res.status(429).json({ error: 'Too many sign-in attempts for this account. Please wait 15 minutes and try again.' });
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(normalized);
  // Compare against a dummy hash when the user does not exist so response
  // timing does not reveal which emails have accounts.
  const valid = bcrypt.compareSync(String(password), user ? user.password_hash : DUMMY_HASH);
  if (!user || !valid) {
    recordFailure(normalized);
    return res.status(401).json({ error: 'Invalid email or password' });
  }
  failures.delete(normalized);
  if (user.status === 'revoked') {
    return res.status(403).json({ error: 'This login has been revoked' });
  }

  const dealership = db.prepare('SELECT * FROM dealerships WHERE id = ?').get(user.dealership_id);
  if (dealership?.status === 'revoked') {
    return res.status(403).json({ error: 'This dealership has been revoked' });
  }
  db.prepare("UPDATE users SET last_login_at = datetime('now') WHERE id = ?").run(user.id);
  user.last_login_at = new Date().toISOString();
  const token = signUser(user, dealership);
  res.json({ token, user: userPayload(user, dealership) });
});

router.post('/demo-login', (_req, res) => {
  cleanupStaleDemoDealerships();
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const dealershipInfo = db.prepare(`
    INSERT INTO dealerships (
      name, legal_name, address, city, state, zip, phone, email, website,
      public_slug, public_domain, public_site_enabled, default_doc_fee, default_tax_rate
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 399, 7.25)
  `).run(
    `Unit Navigator Demo ${stamp}`,
    'Unit Navigator Demo Dealer',
    '205 E State Rd',
    'Pleasant Grove',
    'UT',
    '84062',
    '(801) 555-0100',
    'demo@unitnavigator.com',
    'https://unitnavigator.com/demo',
    `demo-${stamp}`,
    'demo.unitnavigator.com'
  );

  const dealershipId = dealershipInfo.lastInsertRowid;
  seedDemoCustomers(dealershipId);

  const password = Math.random().toString(36).slice(2);
  const userInfo = db.prepare(`
    INSERT INTO users (dealership_id, name, email, password_hash, role, status, last_login_at)
    VALUES (?, ?, ?, ?, 'admin', 'active', datetime('now'))
  `).run(
    dealershipId,
    'Demo Dealer',
    `demo+${stamp}@unitnavigator.demo`,
    bcrypt.hashSync(password, 10)
  );

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userInfo.lastInsertRowid);
  const dealership = db.prepare('SELECT * FROM dealerships WHERE id = ?').get(dealershipId);
  const token = signUser(user, dealership, { demo: true });
  res.json({ token, user: userPayload(user, dealership, { demo: true }) });
});

router.post('/demo-clear', (req, res) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.json({ ok: true });
  try {
    const user = jwt.verify(token, JWT_SECRET);
    if (user.demo) cleanupDemoDealership(user.dealership_id);
    res.json({ ok: true });
  } catch {
    res.json({ ok: true });
  }
});

router.get('/me', (req, res) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Not authenticated' });
  try {
    const user = jwt.verify(token, JWT_SECRET);
    res.json({ user });
  } catch {
    res.status(401).json({ error: 'Invalid session' });
  }
});

module.exports = router;
