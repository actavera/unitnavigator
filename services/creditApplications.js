'use strict';
// Public credit applications. A shopper fills out the form on a dealer's
// showroom; the application is stored for that dealership only and the
// dealer is notified. The application never travels by email: the
// notification only says one arrived, and staff open it in Unit Navigator.
// Social Security numbers are not collected online; the dealer gathers them
// directly when running credit.
const messaging = require('./messaging');

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS credit_applications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dealership_id INTEGER NOT NULL,
    unit_id INTEGER,
    status TEXT NOT NULL DEFAULT 'new' CHECK(status IN ('new','reviewed','converted')),
    first_name TEXT NOT NULL,
    last_name TEXT NOT NULL,
    email TEXT,
    phone TEXT NOT NULL,
    date_of_birth TEXT,
    address TEXT,
    city TEXT,
    state TEXT,
    zip TEXT,
    time_at_residence TEXT,
    housing_status TEXT,
    housing_payment REAL,
    employer TEXT,
    job_title TEXT,
    time_at_job TEXT,
    monthly_income REAL,
    down_payment REAL,
    vehicle_interest TEXT,
    comments TEXT,
    consent_at TEXT NOT NULL,
    consent_text TEXT NOT NULL,
    customer_id INTEGER,
    deal_id INTEGER,
    reviewed_by INTEGER,
    reviewed_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_credit_applications_dealership ON credit_applications (dealership_id, status, created_at);
`;

const CONSENT_TEXT = 'I certify the information I provided is accurate and authorize this dealership to contact me and to obtain my credit report and verify the information for the purpose of financing a vehicle.';
const HOUSING = new Set(['rent', 'own', 'family', 'other']);
const TEXT_LIMITS = {
  first_name: 60, last_name: 60, address: 120, city: 60, time_at_residence: 40, employer: 100, job_title: 60,
  time_at_job: 40, vehicle_interest: 120, comments: 1000,
};

class CreditAppError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

function text(value, max) {
  const t = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return t ? t.slice(0, max) : null;
}

function money(value, max = 1_000_000) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(String(value).replace(/[$,\s]/g, ''));
  if (!Number.isFinite(n) || n < 0 || n > max) throw new CreditAppError('Please enter amounts as numbers.');
  return Math.round(n * 100) / 100;
}

function validate(body, now = Date.now()) {
  const out = {};
  for (const [field, max] of Object.entries(TEXT_LIMITS)) out[field] = text(body[field], max);
  if (!out.first_name || !out.last_name) throw new CreditAppError('Please enter your first and last name.');
  const phoneDigits = String(body.phone || '').replace(/\D/g, '');
  if (phoneDigits.length < 10 || phoneDigits.length > 11) throw new CreditAppError('Please enter a valid phone number.');
  out.phone = text(body.phone, 30);
  const email = text(body.email, 120);
  if (email && !/^[^\s@<>"]+@[^\s@<>"]+\.[a-z]{2,}$/i.test(email)) throw new CreditAppError('Please enter a valid email address.');
  out.email = email ? email.toLowerCase() : null;
  const dob = text(body.date_of_birth, 10);
  if (dob) {
    const t = Date.parse(`${dob}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dob) || !Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== dob) throw new CreditAppError('Please enter a valid date of birth.');
    const age = (now - t) / (365.25 * 86400000);
    if (age < 16 || age > 120) throw new CreditAppError('Please enter a valid date of birth.');
  }
  out.date_of_birth = dob;
  const state = text(body.state, 2);
  out.state = state ? state.toUpperCase() : null;
  const zip = text(body.zip, 10);
  if (zip && !/^\d{5}(-\d{4})?$/.test(zip)) throw new CreditAppError('Please enter a valid ZIP code.');
  out.zip = zip;
  out.housing_status = HOUSING.has(body.housing_status) ? body.housing_status : null;
  out.housing_payment = money(body.housing_payment, 100_000);
  out.monthly_income = money(body.monthly_income, 1_000_000);
  out.down_payment = money(body.down_payment, 1_000_000);
  if (body.consent !== true && body.consent !== 'true' && body.consent !== 'on') {
    throw new CreditAppError('Please check the box to authorize the dealership to review your application.');
  }
  return out;
}

async function notifyDealer(db, { dealership, application, send = msg => messaging.sendEmail(msg), env = process.env }) {
  const to = messaging.normalizeEmail(dealership.email) || messaging.normalizeEmail(dealership.representative_email);
  if (!to || !messaging.providerStatus(env).email) return { notified: false };
  const base = (env.PUBLIC_BASE_URL || 'https://unitnavigator.com').replace(/\/$/, '');
  await send({
    to,
    subject: `New credit application: ${application.first_name} ${application.last_name}`,
    text: [
      `A new credit application was submitted on your Unit Navigator showroom.`,
      '',
      `Applicant: ${application.first_name} ${application.last_name}`,
      application.vehicle_interest ? `Vehicle: ${application.vehicle_interest}` : null,
      '',
      `Sign in to review it: ${base}/applications`,
      '',
      'For the applicant\'s privacy, their personal details are only available after signing in.',
    ].filter(line => line !== null).join('\n'),
  });
  return { notified: true };
}

async function submit(db, { dealership, body, now = Date.now(), notify = notifyDealer }) {
  if (body.website) return { id: null, ignored: true }; // honeypot: bots fill hidden fields
  const fields = validate(body, now);
  let unitId = null;
  if (body.unit_id) {
    const unit = db.prepare("SELECT id, year, make, model FROM units WHERE id = ? AND dealership_id = ? AND stage = 'ready' AND archived_at IS NULL").get(Number(body.unit_id), dealership.id);
    if (unit) {
      unitId = unit.id;
      if (!fields.vehicle_interest) fields.vehicle_interest = [unit.year, unit.make, unit.model].filter(Boolean).join(' ');
    }
  }
  const stamp = new Date(now).toISOString();
  const columns = Object.keys(fields);
  const id = Number(db.prepare(`INSERT INTO credit_applications (dealership_id, unit_id, ${columns.join(', ')}, consent_at, consent_text, created_at)
    VALUES (?, ?, ${columns.map(() => '?').join(', ')}, ?, ?, ?)`)
    .run(dealership.id, unitId, ...columns.map(c => fields[c]), stamp, CONSENT_TEXT, stamp).lastInsertRowid);
  // Notification failures never lose the application; it is already saved.
  try { await notify(db, { dealership, application: fields }); } catch (err) { console.error('Credit application notification failed:', err.message); }
  return { id };
}

function list(db, { dealershipId, status }) {
  const rows = db.prepare(`SELECT a.id, a.status, a.first_name, a.last_name, a.phone, a.email, a.vehicle_interest, a.created_at, a.deal_id
    FROM credit_applications a WHERE a.dealership_id = ? ${status ? 'AND a.status = ?' : ''} ORDER BY a.created_at DESC, a.id DESC LIMIT 500`)
    .all(...(status ? [dealershipId, status] : [dealershipId]));
  return rows;
}

function get(db, { dealershipId, id }) {
  const row = db.prepare('SELECT * FROM credit_applications WHERE id = ? AND dealership_id = ?').get(Number(id), dealershipId);
  if (!row) throw new CreditAppError('Application not found', 404);
  return row;
}

function markReviewed(db, { dealershipId, id, actorId, now = Date.now() }) {
  const row = get(db, { dealershipId, id });
  if (row.status === 'new') {
    db.prepare("UPDATE credit_applications SET status = 'reviewed', reviewed_by = ?, reviewed_at = ? WHERE id = ? AND dealership_id = ?")
      .run(actorId, new Date(now).toISOString(), row.id, dealershipId);
  }
  return get(db, { dealershipId, id });
}

// Creates the customer (from the application) and a pending deal, linked to
// the chosen vehicle if it is still available.
function convert(db, { dealershipId, id, actorId, dealType = 'we_finance', now = Date.now() }) {
  return db.transaction(() => {
    const app = get(db, { dealershipId, id });
    if (app.status === 'converted' && app.deal_id) return { customer_id: app.customer_id, deal_id: app.deal_id };
    const address = [app.address, app.city, app.state, app.zip].filter(Boolean).join(', ') || null;
    const customerId = Number(db.prepare(`INSERT INTO customers (dealership_id, first_name, last_name, phone, email, address, employer, monthly_income, time_at_job, time_at_residence)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(dealershipId, app.first_name, app.last_name, app.phone, app.email, address, app.employer, app.monthly_income, app.time_at_job, app.time_at_residence).lastInsertRowid);
    const unit = app.unit_id ? db.prepare("SELECT id FROM units WHERE id = ? AND dealership_id = ? AND stage NOT IN ('sold','archived')").get(app.unit_id, dealershipId) : null;
    const stamp = new Date(now).toISOString();
    const dealId = Number(db.prepare(`INSERT INTO deals (dealership_id, customer_id, unit_id, deal_type, status, last_status_check_at) VALUES (?, ?, ?, ?, 'pending', ?)`)
      .run(dealershipId, customerId, unit ? unit.id : null, ['we_finance', 'bhph', 'they_finance', 'cash'].includes(dealType) ? dealType : 'we_finance', stamp).lastInsertRowid);
    if (unit) db.prepare("UPDATE units SET stage = 'pending' WHERE id = ? AND dealership_id = ? AND stage NOT IN ('sold','archived')").run(unit.id, dealershipId);
    db.prepare(`INSERT INTO activity_logs (dealership_id, entity_type, entity_id, action, note, user_id) VALUES (?, 'deal', ?, 'Deal started', 'From online credit application', ?)`).run(dealershipId, dealId, actorId);
    db.prepare("UPDATE credit_applications SET status = 'converted', customer_id = ?, deal_id = ?, reviewed_by = COALESCE(reviewed_by, ?), reviewed_at = COALESCE(reviewed_at, ?) WHERE id = ? AND dealership_id = ?")
      .run(customerId, dealId, actorId, stamp, app.id, dealershipId);
    return { customer_id: customerId, deal_id: dealId };
  })();
}

function remove(db, { dealershipId, id }) {
  get(db, { dealershipId, id });
  db.prepare('DELETE FROM credit_applications WHERE id = ? AND dealership_id = ?').run(Number(id), dealershipId);
}

function countNew(db, dealershipId) {
  return db.prepare("SELECT COUNT(*) AS n FROM credit_applications WHERE dealership_id = ? AND status = 'new'").get(dealershipId).n;
}

function deleteForDealership(db, dealershipId) {
  db.prepare('DELETE FROM credit_applications WHERE dealership_id = ?').run(dealershipId);
}

module.exports = { SCHEMA_SQL, CONSENT_TEXT, CreditAppError, validate, submit, notifyDealer, list, get, markReviewed, convert, remove, countNew, deleteForDealership };
