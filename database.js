'use strict';
const Database = require('better-sqlite3');
const path = require('path');
const { ensurePrivateDataDir, ensurePrivateDbFiles, assertPrivate } = require('./services/dataDirSecurity');
const { SCHEMA_SQL: IMPORT_HISTORY_SCHEMA } = require('./services/importHistory');
const { SCHEMA_SQL: INVENTORY_TRUTH_SCHEMA } = require('./services/inventoryTruth');
const { SCHEMA_SQL: DEAL_CHECKLIST_SCHEMA } = require('./services/dealChecklist');
const { SCHEMA_SQL: REMINDERS_SCHEMA } = require('./services/reminders');
const { SCHEMA_SQL: TITLE_CASES_SCHEMA } = require('./services/titleCases');
const { SCHEMA_SQL: USAGE_SCHEMA } = require('./services/usage');
const { SCHEMA_SQL: CREDIT_APPS_SCHEMA } = require('./services/creditApplications');

const dataDir = process.env.UNITNAV_DATA_DIR
  ? path.resolve(process.env.UNITNAV_DATA_DIR)
  : path.join(__dirname, 'data');
const dbFilePath = path.join(dataDir, 'unitnavigator.db');

// The data directory holds the database, WAL/SHM files and signed-document
// archives. Make it private to the runtime account before anything is opened
// (see services/dataDirSecurity.js for why this is a directory + file mode
// and not a global umask).
ensurePrivateDataDir(dataDir);
ensurePrivateDbFiles(dbFilePath); // files left behind by an older deployment

const db = new Database(dbFilePath);
// Tighten the main file BEFORE enabling WAL: SQLite creates -wal/-shm with the
// main file's permissions, so they come out 0600 now and after every restart.
ensurePrivateDbFiles(dbFilePath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
ensurePrivateDbFiles(dbFilePath);
assertPrivate(dataDir, dbFilePath);

db.exec(`
  CREATE TABLE IF NOT EXISTS dealerships (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    status TEXT DEFAULT 'active',
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dealership_id INTEGER REFERENCES dealerships(id),
    name TEXT NOT NULL,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT DEFAULT 'staff' CHECK(role IN ('super_admin','admin','manager','staff')),
    permissions TEXT DEFAULT NULL,
    status TEXT DEFAULT 'active' CHECK(status IN ('active','revoked')),
    last_login_at TEXT DEFAULT NULL,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS units (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dealership_id INTEGER REFERENCES dealerships(id),
    vin TEXT NOT NULL,
    stock_number TEXT,
    year INTEGER,
    make TEXT,
    model TEXT,
    trim TEXT,
    body_style TEXT,
    color TEXT,
    mileage INTEGER DEFAULT 0,
    stage TEXT DEFAULT 'acquired'
      CHECK(stage IN ('acquired','transport','screening','recon','ready','pending','sold','archived')),
    acquisition_cost REAL DEFAULT 0,
    transport_cost REAL DEFAULT 0,
    repair_cost REAL DEFAULT 0,
    repair_items TEXT DEFAULT '[]',
    detail_cost REAL DEFAULT 0,
    other_cost REAL DEFAULT 0,
    asking_price REAL,
    minimum_price REAL,
    sold_price REAL,
    acquisition_source TEXT,
    acquisition_date TEXT,
    notes TEXT,
    photos TEXT DEFAULT '[]',
    created_at TEXT DEFAULT (datetime('now')),
    sold_at TEXT,
    archived_at TEXT
  );

  CREATE TABLE IF NOT EXISTS customers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dealership_id INTEGER REFERENCES dealerships(id),
    first_name TEXT,
    last_name TEXT,
    phone TEXT,
    email TEXT,
    address TEXT,
    previous_address TEXT,
    employer TEXT,
    monthly_income REAL,
    time_at_job TEXT,
    time_at_residence TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS credit_pulls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dealership_id INTEGER REFERENCES dealerships(id),
    customer_id INTEGER REFERENCES customers(id),
    provider TEXT DEFAULT 'mock',
    provider_status TEXT,
    result_summary TEXT,
    score_placeholder INTEGER,
    consent_confirmed INTEGER DEFAULT 0,
    vehicle_interest TEXT,
    notes TEXT,
    pulled_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS deals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dealership_id INTEGER REFERENCES dealerships(id),
    customer_id INTEGER REFERENCES customers(id),
    unit_id INTEGER REFERENCES units(id),
    credit_pull_id INTEGER REFERENCES credit_pulls(id),
    deal_type TEXT CHECK(deal_type IN ('we_finance','bhph','they_finance','cash')),
    status TEXT DEFAULT 'pending'
      CHECK(status IN ('pending','closed','dead','vehicle_changed')),
    next_follow_up_at TEXT,
    last_status_check_at TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    closed_at TEXT
  );

  CREATE TABLE IF NOT EXISTS documents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dealership_id INTEGER REFERENCES dealerships(id),
    customer_id INTEGER REFERENCES customers(id),
    deal_id INTEGER REFERENCES deals(id),
    document_type TEXT,
    file_url TEXT,
    status TEXT DEFAULT 'missing'
      CHECK(status IN ('missing','uploaded','reviewed','rejected')),
    uploaded_at TEXT
  );

  CREATE TABLE IF NOT EXISTS esign_envelopes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dealership_id INTEGER REFERENCES dealerships(id),
    deal_id INTEGER REFERENCES deals(id),
    provider TEXT DEFAULT 'docuseal',
    provider_envelope_id TEXT NOT NULL,
    title TEXT,
    status TEXT DEFAULT 'pending',
    signer_summary TEXT DEFAULT '[]',
    signing_url TEXT,
    archive_path TEXT,
    provider_response TEXT,
    created_by INTEGER REFERENCES users(id),
    created_at TEXT DEFAULT (datetime('now')),
    completed_at TEXT,
    archived_at TEXT
  );

  CREATE TABLE IF NOT EXISTS activity_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dealership_id INTEGER,
    entity_type TEXT,
    entity_id INTEGER,
    action TEXT NOT NULL,
    note TEXT,
    user_id INTEGER,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS platform_sold_units (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dealership_id INTEGER,
    unit_id INTEGER NOT NULL UNIQUE,
    year INTEGER,
    make TEXT,
    model TEXT,
    trim TEXT,
    mileage INTEGER DEFAULT 0,
    recon_cost REAL DEFAULT 0,
    final_listing_price REAL,
    sold_price REAL,
    market_zip TEXT,
    sold_at TEXT,
    days_in_inventory INTEGER,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  );
`);

const unitSchema = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'units'").get()?.sql || '';
if (unitSchema && !unitSchema.includes("'screening'")) {
  db.exec(`
    PRAGMA foreign_keys = OFF;
    ALTER TABLE units RENAME TO units_old_stage_migration;
    CREATE TABLE units (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dealership_id INTEGER REFERENCES dealerships(id),
      vin TEXT NOT NULL,
      stock_number TEXT,
      year INTEGER,
      make TEXT,
      model TEXT,
      trim TEXT,
      body_style TEXT,
      color TEXT,
      mileage INTEGER DEFAULT 0,
      stage TEXT DEFAULT 'acquired'
        CHECK(stage IN ('acquired','transport','screening','recon','ready','pending','sold','archived')),
      acquisition_cost REAL DEFAULT 0,
      transport_cost REAL DEFAULT 0,
      repair_cost REAL DEFAULT 0,
      repair_items TEXT DEFAULT '[]',
      detail_cost REAL DEFAULT 0,
      other_cost REAL DEFAULT 0,
      asking_price REAL,
      minimum_price REAL,
      sold_price REAL,
      acquisition_source TEXT,
      acquisition_date TEXT,
      notes TEXT,
      photos TEXT DEFAULT '[]',
      created_at TEXT DEFAULT (datetime('now')),
      sold_at TEXT,
      archived_at TEXT
    );
    INSERT INTO units (
      id, dealership_id, vin, stock_number, year, make, model, trim, body_style, color, mileage, stage,
      acquisition_cost, transport_cost, repair_cost, detail_cost, other_cost, asking_price,
      minimum_price, sold_price, acquisition_source, acquisition_date, notes, photos,
      created_at, sold_at, archived_at
    )
    SELECT
      id, dealership_id, vin, NULL AS stock_number, year, make, model, trim, body_style, color, mileage, stage,
      acquisition_cost, transport_cost, repair_cost, detail_cost, other_cost, asking_price,
      minimum_price, sold_price, acquisition_source, acquisition_date, notes, photos,
      created_at, sold_at, archived_at
    FROM units_old_stage_migration;
    DROP TABLE units_old_stage_migration;
    PRAGMA foreign_keys = ON;
  `);
}

const dealsSchema = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'deals'").get()?.sql || '';
if (dealsSchema.includes('units_old_stage_migration')) {
  db.exec(`
    PRAGMA foreign_keys = OFF;
    ALTER TABLE deals RENAME TO deals_old_unit_fk_migration;
    CREATE TABLE deals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dealership_id INTEGER REFERENCES dealerships(id),
      customer_id INTEGER REFERENCES customers(id),
      unit_id INTEGER REFERENCES units(id),
      credit_pull_id INTEGER REFERENCES credit_pulls(id),
      deal_type TEXT CHECK(deal_type IN ('we_finance','bhph','they_finance','cash')),
      status TEXT DEFAULT 'pending'
        CHECK(status IN ('pending','closed','dead','vehicle_changed')),
      next_follow_up_at TEXT,
      last_status_check_at TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      closed_at TEXT
    );
    INSERT INTO deals (
      id, dealership_id, customer_id, unit_id, credit_pull_id, deal_type, status,
      next_follow_up_at, last_status_check_at, created_at, closed_at
    )
    SELECT
      id, dealership_id, customer_id, unit_id, credit_pull_id, deal_type, status,
      next_follow_up_at, last_status_check_at, created_at, closed_at
    FROM deals_old_unit_fk_migration;
    DROP TABLE deals_old_unit_fk_migration;
    PRAGMA foreign_keys = ON;
  `);
}

// The migration above renames `deals` out from under `documents.deal_id`'s
// foreign key, but SQLite's ALTER TABLE RENAME does not rewrite that
// reference in the *other* table's schema text, so any database that went
// through it before this fix was added is left with `documents.deal_id`
// still pointing at the now-dropped `deals_old_unit_fk_migration` table.
// That doesn't break normal reads, but it makes any statement SQLite needs
// to compile against `documents` (e.g. `DELETE FROM documents WHERE ...`)
// fail with "no such table: main.deals_old_unit_fk_migration". Repair it,
// idempotently, by recreating `documents` with the correct reference.
const documentsSchema = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'documents'").get()?.sql || '';
if (documentsSchema.includes('deals_old_unit_fk_migration')) {
  db.exec(`
    PRAGMA foreign_keys = OFF;
    ALTER TABLE documents RENAME TO documents_old_deal_fk_migration;
    CREATE TABLE documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dealership_id INTEGER REFERENCES dealerships(id),
      customer_id INTEGER REFERENCES customers(id),
      deal_id INTEGER REFERENCES deals(id),
      document_type TEXT,
      file_url TEXT,
      status TEXT DEFAULT 'missing'
        CHECK(status IN ('missing','uploaded','reviewed','rejected')),
      uploaded_at TEXT
    );
    INSERT INTO documents (id, dealership_id, customer_id, deal_id, document_type, file_url, status, uploaded_at)
    SELECT id, dealership_id, customer_id, deal_id, document_type, file_url, status, uploaded_at
    FROM documents_old_deal_fk_migration;
    DROP TABLE documents_old_deal_fk_migration;
    PRAGMA foreign_keys = ON;
  `);
}

const unitColumns = db.prepare("PRAGMA table_info(units)").all().map(col => col.name);
if (!unitColumns.includes('repair_items')) {
  db.exec("ALTER TABLE units ADD COLUMN repair_items TEXT DEFAULT '[]'");
}
if (!unitColumns.includes('stock_number')) {
  db.exec("ALTER TABLE units ADD COLUMN stock_number TEXT");
}
if (!unitColumns.includes('last_age_check_at')) {
  db.exec("ALTER TABLE units ADD COLUMN last_age_check_at TEXT");
}
// Responsible employee for an active unit (nullable: existing units stay
// unassigned). History lives in unit_assignments.
if (!unitColumns.includes('assigned_user_id')) {
  db.exec("ALTER TABLE units ADD COLUMN assigned_user_id INTEGER");
}

const dealColumns = db.prepare("PRAGMA table_info(deals)").all().map(col => col.name);
if (!dealColumns.includes('last_status_check_at')) {
  db.exec("ALTER TABLE deals ADD COLUMN last_status_check_at TEXT");
}

const customerColumns = db.prepare("PRAGMA table_info(customers)").all().map(col => col.name);
if (!customerColumns.includes('id_number')) {
  db.exec("ALTER TABLE customers ADD COLUMN id_number TEXT");
}

const esignEnvelopeColumns = db.prepare("PRAGMA table_info(esign_envelopes)").all().map(col => col.name);
if (!esignEnvelopeColumns.includes('audit_log_path')) {
  db.exec("ALTER TABLE esign_envelopes ADD COLUMN audit_log_path TEXT");
}

const dealershipColumns = db.prepare("PRAGMA table_info(dealerships)").all().map(col => col.name);
function addDealershipColumn(column, ddl) {
  if (!dealershipColumns.includes(column)) db.exec(`ALTER TABLE dealerships ADD COLUMN ${ddl}`);
}
addDealershipColumn('legal_name', 'legal_name TEXT');
addDealershipColumn('dealer_number', 'dealer_number TEXT');
addDealershipColumn('address', 'address TEXT');
addDealershipColumn('city', 'city TEXT');
addDealershipColumn('state', "state TEXT DEFAULT 'UT'");
addDealershipColumn('zip', 'zip TEXT');
addDealershipColumn('phone', 'phone TEXT');
addDealershipColumn('email', 'email TEXT');
addDealershipColumn('website', 'website TEXT');
addDealershipColumn('representative_name', 'representative_name TEXT');
addDealershipColumn('representative_title', 'representative_title TEXT');
addDealershipColumn('representative_email', 'representative_email TEXT');
addDealershipColumn('default_doc_fee', 'default_doc_fee REAL DEFAULT 399');
addDealershipColumn('default_filing_fee', 'default_filing_fee REAL DEFAULT 0');
addDealershipColumn('default_lender_fee', 'default_lender_fee REAL DEFAULT 0');
addDealershipColumn('default_license_fee', 'default_license_fee REAL DEFAULT 75.5');
addDealershipColumn('default_plate_fee', 'default_plate_fee REAL DEFAULT 12.5');
addDealershipColumn('default_age_property_tax', 'default_age_property_tax REAL DEFAULT 80');
addDealershipColumn('default_title_fee', 'default_title_fee REAL DEFAULT 6');
addDealershipColumn('default_emissions_fee', 'default_emissions_fee REAL DEFAULT 30');
addDealershipColumn('default_tax_rate', 'default_tax_rate REAL DEFAULT 7.25');
addDealershipColumn('public_slug', 'public_slug TEXT');
addDealershipColumn('public_domain', 'public_domain TEXT');
addDealershipColumn('logo_url', 'logo_url TEXT');
// Public showroom visibility is opt-in. This default only applies to databases
// created fresh from this code: SQLite cannot change an existing column's
// default, so an already-deployed database keeps DEFAULT 1 at the table level
// and every INSERT INTO dealerships must set public_site_enabled explicitly
// (routes/admin.js does). Existing rows are never modified here.
addDealershipColumn('public_site_enabled', 'public_site_enabled INTEGER DEFAULT 0');
addDealershipColumn('public_apr_options', "public_apr_options TEXT DEFAULT '9.99,7.99,12.99,18.99'");
addDealershipColumn('public_share_title', 'public_share_title TEXT');
addDealershipColumn('public_share_description', 'public_share_description TEXT');
addDealershipColumn('public_share_image_url', 'public_share_image_url TEXT');
addDealershipColumn('dealercenter_sftp_username', 'dealercenter_sftp_username TEXT');
// Inventory review interval (7-90 days). Existing dealerships get 30, the
// interval the aging alerts have always used.
addDealershipColumn('inventory_review_interval_days', 'inventory_review_interval_days INTEGER DEFAULT 30');
// Missing-document reminders: every channel starts disabled.
addDealershipColumn('reminders_email_enabled', 'reminders_email_enabled INTEGER DEFAULT 0');
addDealershipColumn('reminders_sms_enabled', 'reminders_sms_enabled INTEGER DEFAULT 0');
addDealershipColumn('reminder_first_after_days', 'reminder_first_after_days INTEGER DEFAULT 2');
addDealershipColumn('reminder_interval_days', 'reminder_interval_days INTEGER DEFAULT 3');
addDealershipColumn('reminder_max_attempts', 'reminder_max_attempts INTEGER DEFAULT 3');
addDealershipColumn('timezone', "timezone TEXT DEFAULT 'America/Denver'");

db.prepare(`
  UPDATE dealerships
  SET legal_name = COALESCE(NULLIF(legal_name, ''), name),
      state = COALESCE(NULLIF(state, ''), 'UT'),
      default_doc_fee = COALESCE(default_doc_fee, 399),
      default_filing_fee = COALESCE(default_filing_fee, 0),
      default_lender_fee = COALESCE(default_lender_fee, 0),
      default_license_fee = COALESCE(default_license_fee, 75.5),
      default_plate_fee = COALESCE(default_plate_fee, 12.5),
      default_age_property_tax = COALESCE(default_age_property_tax, 80),
      default_title_fee = COALESCE(default_title_fee, 6),
      default_emissions_fee = COALESCE(default_emissions_fee, 30),
      default_tax_rate = COALESCE(default_tax_rate, 7.25),
      public_apr_options = COALESCE(NULLIF(public_apr_options, ''), '9.99,7.99,12.99,18.99')
`).run();

// Import history (additive; CREATE ... IF NOT EXISTS, no existing data touched).
db.exec(IMPORT_HISTORY_SCHEMA);

// Inventory assignment and disposition history (additive, append-only).
db.exec(INVENTORY_TRUTH_SCHEMA);

// Per-deal document checklist and its status history (additive).
db.exec(DEAL_CHECKLIST_SCHEMA);

// Communications: consent history, message attempts, per-deal reminder state.
db.exec(REMINDERS_SCHEMA);

// Title, plate, and registration cases and their history (additive; no backfill).
db.exec(TITLE_CASES_SCHEMA);

// AI/export usage records and add-on entitlements (additive).
db.exec(USAGE_SCHEMA);

// Online credit applications from dealer showrooms (additive).
db.exec(CREDIT_APPS_SCHEMA);

function slugify(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

db.prepare(`
  UPDATE dealerships
  SET public_slug = lower(
    trim(
      replace(replace(replace(replace(replace(name, '&', ' and '), '.', ''), ',', ''), '''', ''), ' ', '-'),
      '-'
    )
  )
  WHERE public_slug IS NULL OR public_slug = ''
`).run();

db.prepare('SELECT id, name, public_slug FROM dealerships').all().forEach(row => {
  const clean = slugify(row.public_slug || row.name);
  if (clean && clean !== row.public_slug) {
    db.prepare('UPDATE dealerships SET public_slug = ? WHERE id = ?').run(clean, row.id);
  }
});

const userSchema = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'").get()?.sql || '';
const userColumns = db.prepare("PRAGMA table_info(users)").all().map(col => col.name);
if (!userColumns.includes('permissions')) {
  db.exec("ALTER TABLE users ADD COLUMN permissions TEXT DEFAULT NULL");
}
if (!userColumns.includes('last_login_at')) {
  db.exec("ALTER TABLE users ADD COLUMN last_login_at TEXT DEFAULT NULL");
}
if (userSchema && (!userSchema.includes("'super_admin'") || !userColumns.includes('status'))) {
  db.exec(`
    PRAGMA foreign_keys = OFF;
    ALTER TABLE users RENAME TO users_old_admin_migration;
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dealership_id INTEGER REFERENCES dealerships(id),
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT DEFAULT 'staff' CHECK(role IN ('super_admin','admin','manager','staff')),
      permissions TEXT DEFAULT NULL,
      status TEXT DEFAULT 'active' CHECK(status IN ('active','revoked')),
      last_login_at TEXT DEFAULT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
    INSERT INTO users (id, dealership_id, name, email, password_hash, role, permissions, status, last_login_at, created_at)
    SELECT id, dealership_id, name, email, password_hash,
      CASE WHEN role = 'admin' AND lower(email) = 'admin@unitnavigator.com' THEN 'super_admin' ELSE role END,
      permissions,
      'active',
      last_login_at,
      created_at
    FROM users_old_admin_migration;
    DROP TABLE users_old_admin_migration;
    PRAGMA foreign_keys = ON;
  `);
}

// Permission-list format version. Existing rows keep 1, under which
// reports_view still implies contacts_export (unchanged access); saves through
// user management write 2. No stored row is rewritten here.
if (!db.prepare("PRAGMA table_info(users)").all().some(col => col.name === 'password_changed_at')) {
  db.exec("ALTER TABLE users ADD COLUMN password_changed_at TEXT");
}
if (!db.prepare("PRAGMA table_info(users)").all().some(col => col.name === 'permissions_version')) {
  db.exec("ALTER TABLE users ADD COLUMN permissions_version INTEGER DEFAULT 1");
}

db.prepare(`
  UPDATE users
  SET role = 'super_admin', status = 'active'
  WHERE lower(email) = 'admin@unitnavigator.com'
`).run();

db.prepare(`
  INSERT INTO platform_sold_units (
    dealership_id, unit_id, year, make, model, trim, mileage, recon_cost,
    final_listing_price, sold_price, market_zip, sold_at, days_in_inventory
  )
  SELECT
    u.dealership_id, u.id, u.year, u.make, u.model, u.trim, u.mileage,
    COALESCE(u.repair_cost, 0), u.asking_price, u.sold_price, d.zip, u.sold_at,
    CASE
      WHEN u.created_at IS NOT NULL AND u.sold_at IS NOT NULL
      THEN CAST(julianday(u.sold_at) - julianday(u.created_at) AS INTEGER)
      ELSE NULL
    END
  FROM units u
  LEFT JOIN dealerships d ON d.id = u.dealership_id
  WHERE u.stage = 'sold'
    AND u.sold_price IS NOT NULL
    AND u.sold_price > 0
    AND NOT EXISTS (SELECT 1 FROM platform_sold_units p WHERE p.unit_id = u.id)
`).run();

module.exports = db;
// Exposed so other modules (e.g. the e-sign archive directory) resolve
// relative to the same, test-overridable data directory rather than
// hardcoding their own path back to the repo root.
module.exports.dataDir = dataDir;
module.exports.dbFilePath = dbFilePath;
