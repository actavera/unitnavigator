'use strict';
// Public online credit applications: submitted from a dealer's showroom
// without login, stored for that dealership only, never emailed in full,
// and handled by staff with identity-tier permissions.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('node:child_process');
const jwt = require('jsonwebtoken');
const Database = require('better-sqlite3');
const apps = require('../services/creditApplications');

const REPO_ROOT = path.join(__dirname, '..');
const JWT_SECRET = 'test-only-secret-do-not-use-in-prod';
let child;
let baseUrl;
let tmpDataDir;

test.before(async () => {
  tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unitnav-credit-apps-test-'));
  const port = 9200 + Math.floor(Math.random() * 300);
  baseUrl = `http://127.0.0.1:${port}`;
  const env = { ...process.env, PORT: String(port), UNITNAV_DATA_DIR: tmpDataDir, JWT_SECRET, NODE_ENV: 'test' };
  delete env.OPENAI_API_KEY;
  delete env.POSTMARK_SERVER_TOKEN;
  child = spawn(process.execPath, ['server.js'], { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const deadline = Date.now() + 10000;
  for (;;) {
    try { await fetch(`${baseUrl}/healthz`); break; } catch { /* not up */ }
    if (Date.now() > deadline) throw new Error('server did not start');
    await new Promise(r => setTimeout(r, 100));
  }
});
test.after(() => { if (child) child.kill(); fs.rmSync(tmpDataDir, { recursive: true, force: true }); });

async function api(token, method, urlPath, body) {
  const res = await fetch(`${baseUrl}${urlPath}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, body: json, text };
}
const withDb = fn => { const db = new Database(path.join(tmpDataDir, 'unitnavigator.db')); try { return fn(db); } finally { db.close(); } };

async function dealer(publicSite = true) {
  const res = await fetch(`${baseUrl}/api/auth/demo-login`, { method: 'POST' });
  const token = (await res.json()).token;
  const dealershipId = jwt.decode(token).dealership_id;
  const slug = `apply-${dealershipId}`;
  withDb(db => db.prepare('UPDATE dealerships SET public_site_enabled = ?, public_slug = ? WHERE id = ?').run(publicSite ? 1 : 0, slug, dealershipId));
  return { token, dealershipId, slug };
}
function user(dealershipId, permissions) {
  const id = withDb(db => Number(db.prepare(`INSERT INTO users (dealership_id, name, email, password_hash, role, permissions, permissions_version, status) VALUES (?, 'U', ?, 'x', 'staff', ?, 2, 'active')`).run(dealershipId, `u-${Date.now()}-${Math.random()}@example.invalid`, JSON.stringify(permissions)).lastInsertRowid));
  return jwt.sign({ id }, JWT_SECRET);
}
const VALID = { first_name: 'Jamie', last_name: 'Applicant', phone: '801-555-0144', email: 'jamie@example.com', date_of_birth: '1990-05-01', monthly_income: '4,200', employer: 'Acme', consent: true };

test('the public form is served without login and showroom links point to it', async () => {
  const page = await fetch(`${baseUrl}/apply`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Credit Application/);
  const showroom = await (await fetch(`${baseUrl}/showroom`)).text();
  assert.ok(!showroom.includes('href="/credit/new"'), 'no links to the staff-only credit page');
});

test('submission is stored for the right dealership only; validation, consent, honeypot, disabled dealers', async () => {
  const a = await dealer();
  const off = await dealer(false);
  assert.equal((await api(null, 'POST', `/api/public/credit-applications?dealer=${off.slug}`, VALID)).status, 404);
  assert.equal((await api(null, 'POST', '/api/public/credit-applications?dealer=nobody-here', VALID)).status, 404);
  assert.equal((await api(null, 'POST', `/api/public/credit-applications?dealer=${a.slug}`, { ...VALID, consent: false })).status, 400);
  assert.equal((await api(null, 'POST', `/api/public/credit-applications?dealer=${a.slug}`, { ...VALID, phone: '123' })).status, 400);
  assert.equal((await api(null, 'POST', `/api/public/credit-applications?dealer=${a.slug}`, { ...VALID, date_of_birth: '2030-01-01' })).status, 400);
  assert.equal((await api(null, 'POST', `/api/public/credit-applications?dealer=${a.slug}`, { ...VALID, website: 'spam' })).status, 201);
  const ok = await api(null, 'POST', `/api/public/credit-applications?dealer=${a.slug}`, { ...VALID, ssn: '123-45-6789' });
  assert.equal(ok.status, 201);
  assert.ok(!ok.text.includes('Jamie'), 'response echoes nothing back');
  const rows = withDb(db => db.prepare('SELECT * FROM credit_applications WHERE dealership_id = ?').all(a.dealershipId));
  assert.equal(rows.length, 1, 'honeypot submission ignored');
  assert.equal(rows[0].monthly_income, 4200);
  assert.ok(!JSON.stringify(rows[0]).includes('123-45-6789'), 'SSN never stored');
  assert.equal(rows[0].consent_text, apps.CONSENT_TEXT);
});

test('staff access: identity-tier permissions, tenant isolation, review, convert, delete', async () => {
  const a = await dealer();
  const b = await dealer();
  await api(null, 'POST', `/api/public/credit-applications?dealer=${a.slug}`, VALID);
  const viewOnly = user(a.dealershipId, ['deals_view']);
  const paper = user(a.dealershipId, ['paperwork_manage']);
  assert.equal((await api(viewOnly, 'GET', '/api/applications')).status, 403);
  const list = await api(paper, 'GET', '/api/applications');
  assert.equal(list.status, 200);
  assert.equal(list.body.new_count, 1);
  const id = list.body.applications[0].id;
  assert.equal((await api(b.token, 'GET', `/api/applications/${id}`)).status, 404, 'other dealership');
  assert.equal((await api(b.token, 'GET', '/api/applications')).body.applications.length, 0);
  const opened = await api(paper, 'GET', `/api/applications/${id}`);
  assert.equal(opened.body.application.status, 'reviewed');
  assert.equal(opened.body.application.date_of_birth, '1990-05-01');
  assert.equal((await api(paper, 'POST', `/api/applications/${id}/convert`)).status, 403, 'convert needs deals_manage');
  const conv = await api(a.token, 'POST', `/api/applications/${id}/convert`, { deal_type: 'bhph' });
  assert.equal(conv.status, 201);
  withDb(db => {
    const c = db.prepare('SELECT first_name, employer, monthly_income FROM customers WHERE id = ?').get(conv.body.customer_id);
    assert.deepEqual(c, { first_name: 'Jamie', employer: 'Acme', monthly_income: 4200 });
    assert.equal(db.prepare('SELECT status, deal_type FROM deals WHERE id = ?').get(conv.body.deal_id).deal_type, 'bhph');
  });
  assert.equal((await api(a.token, 'POST', `/api/applications/${id}/convert`)).body.deal_id, conv.body.deal_id, 'idempotent');
  assert.equal((await api(a.token, 'GET', '/api/dashboard')).body.metrics.credit_applications_new, 0);
  assert.equal((await api(paper, 'DELETE', `/api/applications/${id}`)).status, 200);
  await api(null, 'POST', `/api/public/credit-applications?dealer=${a.slug}`, VALID);
  await api(a.token, 'POST', '/api/auth/demo-clear');
  assert.equal(withDb(db => db.prepare('SELECT COUNT(*) AS n FROM credit_applications WHERE dealership_id = ?').get(a.dealershipId).n), 0, 'demo cleanup');
});

test('dealer notification carries no personal details and only sends when email is configured', async () => {
  const sent = [];
  const dealership = { email: 'sales@dealer.example.com' };
  const application = { first_name: 'Jamie', last_name: 'Applicant', vehicle_interest: '2020 Kia Soul', date_of_birth: '1990-05-01', phone: '801-555-0144', monthly_income: 4200 };
  assert.deepEqual(await apps.notifyDealer(null, { dealership, application, send: async m => sent.push(m), env: {} }), { notified: false });
  await apps.notifyDealer(null, { dealership, application, send: async m => sent.push(m), env: { POSTMARK_SERVER_TOKEN: 'x', REMINDER_EMAIL_FROM: 'a@b.com' } });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'sales@dealer.example.com');
  assert.ok(!/1990|801-555|4200/.test(sent[0].text), 'no DOB, phone, or income in email');
  assert.match(sent[0].text, /\/applications/);
});
