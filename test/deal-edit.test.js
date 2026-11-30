'use strict';
// Editing a pending deal (vehicle swap, deal type) and the safer delete rules.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('node:child_process');
const jwt = require('jsonwebtoken');
const Database = require('better-sqlite3');

const REPO_ROOT = path.join(__dirname, '..');
const JWT_SECRET = 'test-only-secret-do-not-use-in-prod';
let child;
let baseUrl;
let tmpDataDir;

test.before(async () => {
  tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unitnav-deal-edit-test-'));
  const port = 8900 + Math.floor(Math.random() * 300);
  baseUrl = `http://127.0.0.1:${port}`;
  const env = { ...process.env, PORT: String(port), UNITNAV_DATA_DIR: tmpDataDir, JWT_SECRET, NODE_ENV: 'test' };
  delete env.OPENAI_API_KEY;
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
  const res = await fetch(`${baseUrl}${urlPath}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const withDb = fn => { const db = new Database(path.join(tmpDataDir, 'unitnavigator.db')); try { return fn(db); } finally { db.close(); } };
const stage = id => withDb(db => db.prepare('SELECT stage FROM units WHERE id = ?').get(id).stage);

let seq = 0;
async function dealer() {
  const res = await fetch(`${baseUrl}/api/auth/demo-login`, { method: 'POST' });
  const token = (await res.json()).token;
  return { token, dealershipId: jwt.decode(token).dealership_id };
}
function unit(dealershipId, stageName = 'ready') {
  seq += 1;
  return withDb(db => Number(db.prepare("INSERT INTO units (dealership_id, vin, year, make, model, stage, acquisition_cost) VALUES (?, ?, 2020, 'Kia', ?, ?, 100)").run(dealershipId, `EDITVIN${String(seq).padStart(10, '0')}`, `Model${seq}`, stageName).lastInsertRowid));
}

test('swapping the vehicle on a pending deal releases the old one and holds the new one', async () => {
  const a = await dealer();
  const oldUnit = unit(a.dealershipId);
  const newUnit = unit(a.dealershipId);
  const made = await api(a.token, 'POST', '/api/deals', { customer: { name: 'Swap Buyer' }, unit_id: oldUnit, deal_type: 'cash' });
  const dealId = made.body.deal ? made.body.deal.id : made.body.id;
  assert.equal(stage(oldUnit), 'pending');
  const r = await api(a.token, 'PATCH', `/api/deals/${dealId}`, { unit_id: newUnit, deal_type: 'bhph' });
  assert.equal(r.status, 200);
  assert.equal(r.body.deal.unit_id, newUnit);
  assert.equal(r.body.deal.deal_type, 'bhph');
  assert.deepEqual([stage(oldUnit), stage(newUnit)], ['ready', 'pending']);
  assert.ok(withDb(db => db.prepare("SELECT 1 FROM activity_logs WHERE entity_type = 'deal' AND entity_id = ? AND action = 'Vehicle changed'").get(dealId)));
  assert.equal(withDb(db => db.prepare('SELECT COUNT(*) AS n FROM deals WHERE dealership_id = ?').get(a.dealershipId).n) >= 1, true);
});

test('the old vehicle stays pending if another pending deal still holds it', async () => {
  const a = await dealer();
  const shared = unit(a.dealershipId);
  const other = unit(a.dealershipId);
  const d1 = (await api(a.token, 'POST', '/api/deals', { customer: { name: 'One' }, unit_id: shared, deal_type: 'cash' })).body;
  await api(a.token, 'POST', '/api/deals', { customer: { name: 'Two' }, unit_id: shared, deal_type: 'cash' });
  await api(a.token, 'PATCH', `/api/deals/${d1.deal ? d1.deal.id : d1.id}`, { unit_id: other });
  assert.equal(stage(shared), 'pending');
});

test('validation, tenancy, permissions, and non-pending deals', async () => {
  const a = await dealer();
  const b = await dealer();
  const u = unit(a.dealershipId);
  const sold = unit(a.dealershipId, 'sold');
  const otherUnit = unit(b.dealershipId);
  const d = (await api(a.token, 'POST', '/api/deals', { customer: { name: 'Val' }, unit_id: u, deal_type: 'cash' })).body;
  const id = d.deal ? d.deal.id : d.id;
  assert.equal((await api(a.token, 'PATCH', `/api/deals/${id}`, { unit_id: sold })).status, 409);
  assert.equal((await api(a.token, 'PATCH', `/api/deals/${id}`, { unit_id: otherUnit })).status, 400);
  assert.equal((await api(a.token, 'PATCH', `/api/deals/${id}`, { deal_type: 'lease' })).status, 400);
  assert.equal((await api(b.token, 'PATCH', `/api/deals/${id}`, { deal_type: 'bhph' })).status, 404);
  const viewerId = withDb(db => Number(db.prepare(`INSERT INTO users (dealership_id, name, email, password_hash, role, permissions, permissions_version, status) VALUES (?, 'V', ?, 'x', 'staff', '["deals_view"]', 2, 'active')`).run(a.dealershipId, `v-${Date.now()}@example.invalid`).lastInsertRowid));
  assert.equal((await api(jwt.sign({ id: viewerId }, JWT_SECRET), 'PATCH', `/api/deals/${id}`, { deal_type: 'bhph' })).status, 403);
  await api(a.token, 'PATCH', `/api/deals/${id}/status`, { status: 'dead' });
  assert.equal((await api(a.token, 'PATCH', `/api/deals/${id}`, { deal_type: 'bhph' })).status, 409);
});

test('delete: pending duplicates can be removed (vehicle released); closed deals and deals with contracts cannot', async () => {
  const a = await dealer();
  const u = unit(a.dealershipId);
  const dup = (await api(a.token, 'POST', '/api/deals', { customer: { name: 'Dup' }, unit_id: u, deal_type: 'cash' })).body;
  const dupId = dup.deal ? dup.deal.id : dup.id;
  assert.equal((await api(a.token, 'DELETE', `/api/deals/${dupId}`)).status, 200);
  assert.equal(stage(u), 'ready');
  const closed = (await api(a.token, 'POST', '/api/deals', { customer: { name: 'Sold' }, deal_type: 'cash' })).body;
  const closedId = closed.deal ? closed.deal.id : closed.id;
  await api(a.token, 'PATCH', `/api/deals/${closedId}/status`, { status: 'closed' });
  assert.equal((await api(a.token, 'DELETE', `/api/deals/${closedId}`)).status, 409);
  const withContract = (await api(a.token, 'POST', '/api/deals', { customer: { name: 'Contract' }, deal_type: 'cash' })).body;
  const cId = withContract.deal ? withContract.deal.id : withContract.id;
  withDb(db => db.prepare("INSERT INTO esign_envelopes (dealership_id, deal_id, provider, provider_envelope_id, status) VALUES (?, ?, 'docuseal', 'X1', 'pending')").run(a.dealershipId, cId));
  assert.equal((await api(a.token, 'DELETE', `/api/deals/${cId}`)).status, 409);
});

test('vehicle page returns the buyer of a closed deal (deals_view only), preferring the closed deal', async () => {
  const a = await dealer();
  const u = unit(a.dealershipId);
  const d = (await api(a.token, 'POST', '/api/deals', { customer: { name: 'Pat Buyer' }, unit_id: u, deal_type: 'cash' })).body;
  const dealId = d.deal ? d.deal.id : d.id;
  await api(a.token, 'POST', '/api/deals', { customer: { name: 'Later Shopper' }, unit_id: u, deal_type: 'cash' });
  await api(a.token, 'PATCH', `/api/deals/${dealId}/status`, { status: 'closed' });
  const detail = await api(a.token, 'GET', `/api/inventory/${u}`);
  assert.equal(detail.body.deal.id, dealId);
  assert.equal(detail.body.deal.status, 'closed');
  assert.equal(`${detail.body.deal.first_name} ${detail.body.deal.last_name}`, 'Pat Buyer');
  const invOnly = withDb(db => Number(db.prepare(`INSERT INTO users (dealership_id, name, email, password_hash, role, permissions, permissions_version, status) VALUES (?, 'Inv', ?, 'x', 'staff', '["inventory_view"]', 2, 'active')`).run(a.dealershipId, `inv-${Date.now()}@example.invalid`).lastInsertRowid));
  assert.equal((await api(jwt.sign({ id: invOnly }, JWT_SECRET), 'GET', `/api/inventory/${u}`)).body.deal, null, 'no customer name without deals_view');
});
