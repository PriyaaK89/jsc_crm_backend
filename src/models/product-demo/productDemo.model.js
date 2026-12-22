// models/demoModel.js
// STEP 2: data-access helpers for the Product Demo module
const db = require('../../config/db'); // mysql2/promise pool (same as the rest of your project)
// <-- path of the MinIO helper file you pasted (exports uploadFileToMinio, getPresignedUrl)
const { uploadFileToMinio, getPresignedUrl } = require('../../utils/fileUpload');
const { HttpError } = require('./httpError');
const customerModel = require('../customer.model');
const { isLedgerAssignedTo } = require('../../utils/ledgerAssignment'); // NEW — several employees per ledger

// ---- CONFIG -----------------------------------------------------------
const APPROVER_ROLES = ['ADMIN', 'SUPER_ADMIN']; // always approve, no permission needed
const APPROVE_PERMISSION = 'demo_approve';        // anyone else, granted individually
const MAX_RESULTS = 3;
const PARTY_TABLE = 'customers';
const PARTY_NAME_COL = 'name';
const MAX_RESULT_PHOTOS = 3;
const RESULT_ELIGIBLE_STATUSES = ['APPROVED', 'IN_PROGRESS'];
const LEDGER_TABLE = 'ledgers';
const LEDGER_NAME_COL = 'ledger_name';
const LEDGER_ASSIGNED_COL = 'employee_under'; // same condition your get-my-assigned-ledgers uses
const LEDGER_CONTACT_COL = null;    
const PARTY_TYPES = ['DISTRIBUTOR', 'RETAILER', 'FARMER'];  
// -------------------------------------------------------------------------

const HAS_PERMISSION_SQL = `EXISTS (
  SELECT 1 FROM user_permissions up
    JOIN permissions p ON p.id = up.permission_id
   WHERE up.user_id = u.id AND up.is_allowed = 1 AND p.code = ?
)`;


// class HttpError extends Error {
//   constructor(status, message) {
//     super(message);
//     this.status = status;
//   }
// }

const nz = (v) => (v === undefined || v === null || v === '' ? null : v);
const toBool = (v) => (v === true || v === 1 || v === '1' || v === 'true' ? 1 : 0);

const SOIL_TYPES = ['LOAMY', 'SANDY', 'CLAY', 'BLACK_COTTON'];
const IRRIGATION_TYPES = ['IRRIGATED', 'RAINFED'];

const strOrNull = (v, max) => {
  const s = (v === undefined || v === null ? '' : String(v)).trim().slice(0, max);
  return s || null;
};

function parseFieldDetails(d) {
  d = d || {};
  const enumOrNull = (v, name, allowed) => {
    if (v === undefined || v === null || v === '') return null;
    const x = String(v).toUpperCase();
    if (!allowed.includes(x)) throw new HttpError(400, `Invalid ${name}`);
    return x;
  };
  const dateOrNull = (v, name) => {
    if (v === undefined || v === null || v === '') return null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) {
      throw new HttpError(400, `${name} must be in YYYY-MM-DD format`);
    }
    return v;
  };
  let landArea = null;
  if (d.land_area !== undefined && d.land_area !== null && d.land_area !== '') {
    landArea = Number(d.land_area);
    if (!Number.isFinite(landArea) || landArea < 0) throw new HttpError(400, 'Invalid land area');
  }
  return {
    village: strOrNull(d.village, 100),
    district: strOrNull(d.district, 100),
    land_area: landArea,
    land_unit: strOrNull(d.land_unit, 30),
    soil_type: enumOrNull(d.soil_type, 'soil type', SOIL_TYPES),
    irrigation_type: enumOrNull(d.irrigation_type, 'irrigation type', IRRIGATION_TYPES),
    sowing_date: dateOrNull(d.sowing_date, 'sowing_date'),
    expected_result_date: dateOrNull(d.expected_result_date, 'expected_result_date'),
  };
}

const DETAIL_COLS = [
  'village', 'district', 'land_area', 'land_unit',
  'soil_type', 'irrigation_type', 'sowing_date', 'expected_result_date',
];
const detailValues = (r) => DETAIL_COLS.map((c) => (r.details ? r.details[c] : null) ?? null);

const EDITABLE_FIELDS = [
 'crop_id', 'party_id', 'demo_type', 'is_distributor_sponsored', "distributor_ledger_id",
  'distributor_name', 'distributor_contact', 'sponsorship_share_pct',
  'village', 'district', 'land_area', 'land_unit',
  'soil_type', 'irrigation_type', 'sowing_date',
  'expected_result_date', 'followup_reminder_date', 'field_officer_id', 'narration',
];

async function syncHeaderFromFirstCustomer(conn, demoId, d) {
  if (!d) return;
  await conn.query(
    `UPDATE demo_requests
        SET village = ?, district = ?, land_area = ?, land_unit = ?,
            soil_type = ?, irrigation_type = ?, sowing_date = ?, expected_result_date = ?
      WHERE id = ?`,
    [d.village, d.district, d.land_area, d.land_unit, d.soil_type,
     d.irrigation_type, d.sowing_date, d.expected_result_date, demoId]
  );
}

// async function getApproverIds(conn, excludeUserId = null) {
//   const [rows] = await conn.query(
//     `SELECT u.id
//        FROM users u
//       WHERE u.is_active = 1
//         AND (u.role IN (?) OR ${HAS_PERMISSION_SQL})`,
//     [APPROVER_ROLES, APPROVE_PERMISSION]
//   );
//   return rows.map((r) => r.id).filter((id) => id !== excludeUserId);
// }

// Turns the sponsorship inputs into the final 4 columns.
// - switch OFF          -> everything NULL
// - ledger id given     -> name (and contact, if not typed) come from the ledger
// - no ledger id        -> manual name/contact as typed
async function resolveDistributor(conn, b, user, isApprover) {
  if (!toBool(b.is_distributor_sponsored)) {
    return {
      distributor_ledger_id: null, distributor_name: null,
      distributor_contact: null, sponsorship_share_pct: null,
    };
  }

  const share = nz(b.sponsorship_share_pct);
  const ledgerId = nz(b.distributor_ledger_id);

  if (!ledgerId) {
    return {
      distributor_ledger_id: null,
      distributor_name: nz(b.distributor_name),
      distributor_contact: nz(b.distributor_contact),
      sponsorship_share_pct: share,
    };
  }


  const [rows] = await conn.query(
    `SELECT l.id, l.${LEDGER_NAME_COL} AS name,
            l.${LEDGER_ASSIGNED_COL} AS assigned,
            (SELECT lod.contact FROM ledger_other_details lod
              WHERE lod.ledger_id = l.id LIMIT 1) AS contact
       FROM ${LEDGER_TABLE} l
      WHERE l.id = ?`,
    [ledgerId]
  );
  if (!rows.length) throw new HttpError(400, 'Selected distributor was not found');
  const l = rows[0];
  // primary employee, or one of the ledger's additional employees
  if (!isApprover && Number(l.assigned) !== Number(user.id) && !(await isLedgerAssignedTo(conn, l.id, user.id))) {
    throw new HttpError(403, 'This distributor is not assigned to you');
  }

  return {
    distributor_ledger_id: l.id,
    distributor_name: l.name,                                 // ledger is the source of truth
    distributor_contact: nz(b.distributor_contact) ?? l.contact, // typed value wins if sent
    sponsorship_share_pct: share,
  };
}

async function getApproverIds(conn, excludeUserId = null) {
  const [rows] = await conn.query(
    `SELECT u.id
       FROM users u
       JOIN roles r ON r.id = u.role_id
      WHERE u.is_active = 1
        AND (r.name IN (?) OR ${HAS_PERMISSION_SQL})`,
    [APPROVER_ROLES, APPROVE_PERMISSION]
  );
  return rows.map((r) => r.id).filter((id) => id !== excludeUserId);
}

async function canApprove(conn, user) {
  const [rows] = await conn.query(
    `SELECT 1
       FROM users u
       JOIN roles r ON r.id = u.role_id
      WHERE u.id = ?
        AND (r.name IN (?) OR ${HAS_PERMISSION_SQL})
      LIMIT 1`,
    [user.id, APPROVER_ROLES, APPROVE_PERMISSION]
  );
  return rows.length > 0;
}
// Is userId the reporting manager of the demo's creator or assigned field officer?
// A manager cannot approve a demo they raised themselves.
async function isReportingManagerOf(conn, userId, demo) {
  if (demo.created_by === userId) return false;
  const ids = [demo.created_by, demo.field_officer_id].filter(Boolean);
  if (!ids.length) return false;
  const [rows] = await conn.query(
    'SELECT 1 FROM users WHERE id IN (?) AND reporting_under = ? LIMIT 1',
    [ids, userId]
  );
  return rows.length > 0;
}

// Global approvers (role / permission) OR the reporting manager of this demo
async function canApproveDemo(conn, user, demo) {
  if (await canApprove(conn, user)) return true;
  return isReportingManagerOf(conn, user.id, demo);
}

async function hasDirectReports(conn, userId) {
  const [rows] = await conn.query(
    'SELECT 1 FROM users WHERE reporting_under = ? AND is_active = 1 LIMIT 1',
    [userId]
  );
  return rows.length > 0;
}

// Active managers of the given users (for notifications)
async function getManagerIds(conn, userIds) {
  const ids = [...new Set(userIds.filter(Boolean))];
  if (!ids.length) return [];
  const [rows] = await conn.query(
    `SELECT DISTINCT m.id
       FROM users u JOIN users m ON m.id = u.reporting_under
      WHERE u.id IN (?) AND m.is_active = 1`,
    [ids]
  );
  return rows.map((r) => r.id);
}
// ------------------------------------------------------------ notifications
// Stored in demo_notifications (separate from the location notifications table).
// Call AFTER commit, fire-and-forget (same pattern as your WhatsApp calls).
async function notifyUsers(userIds, { title, message, demoId, type = 'DEMO_UPDATE' }) {
  const ids = [...new Set(userIds.filter(Boolean))];
  if (!ids.length) return;
  const values = ids.map((id) => [id, demoId, type, title, message]);
  await db.query(
    'INSERT INTO demo_notifications (user_id, demo_id, type, title, message) VALUES ?',
    [values]
  );
  // TODO: also send an FCM push here if you already have a push helper
}

// "DEMO_SUBMITTED,DEMO_EDITED" -> ['DEMO_SUBMITTED','DEMO_EDITED'] (only A-Z and _ allowed)
function parseTypes(raw) {
  if (!raw) return [];
  return String(raw)
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter((s) => /^[A-Z_]+$/.test(s));
}

async function listNotifications(userId, { unreadOnly = false, types = [], pendingOnly = false, page = 1, limit = 20 } = {}) {
  const lim = Math.min(Number(limit) || 20, 100);
  const off = (Math.max(Number(page), 1) - 1) * lim;

  const where = ['n.user_id = ?'];
  const vals = [userId];
  if (unreadOnly) where.push('n.is_read = 0');
  if (types.length) { where.push('n.type IN (?)'); vals.push(types); }
  if (pendingOnly) where.push("d.status = 'PENDING_APPROVAL'");

  const [rows] = await db.query(
    `SELECT n.*, d.demo_no, d.status AS demo_status,
            d.created_by, cu.name AS created_by_name
       FROM demo_notifications n
       LEFT JOIN demo_requests d ON d.id = n.demo_id
       LEFT JOIN users cu ON cu.id = d.created_by
      WHERE ${where.join(' AND ')}
      ORDER BY n.id DESC
      LIMIT ? OFFSET ?`,
    [...vals, lim, off]
  );
  return rows;
}

async function unreadCount(userId, { types = [], pendingOnly = false } = {}) {
  const where = ['n.user_id = ?', 'n.is_read = 0'];
  const vals = [userId];
  if (types.length) { where.push('n.type IN (?)'); vals.push(types); }
  if (pendingOnly) where.push("d.status = 'PENDING_APPROVAL'");

  const [[row]] = await db.query(
    `SELECT COUNT(*) AS cnt
       FROM demo_notifications n
       LEFT JOIN demo_requests d ON d.id = n.demo_id
      WHERE ${where.join(' AND ')}`,
    vals
  );
  return row.cnt;
}



async function markAllRead(userId, { types = [] } = {}) {
  const vals = [userId];
  let typeSql = '';
  if (types.length) { typeSql = 'AND type IN (?)'; vals.push(types); }
  await db.query(
    `UPDATE demo_notifications SET is_read = 1, read_at = NOW()
      WHERE user_id = ? AND is_read = 0 ${typeSql}`,
    vals
  );
}

async function markRead(userId, notificationId) {
  const [r] = await db.query(
    'UPDATE demo_notifications SET is_read = 1, read_at = NOW() WHERE id = ? AND user_id = ?',
    [notificationId, userId]
  );
  return r.affectedRows;
}



// -------------------------------------------------------------------- items
function calcItems(items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new HttpError(400, 'At least one demo item is required');
  }
  let total = 0;
  const clean = items.map((i) => {
    const qty = Number(i.qty);
    const rate = Number(i.rate || 0);
    if (!i.stock_item_id || !(qty > 0) || rate < 0) {
      throw new HttpError(400, 'Invalid demo item (stock_item_id, qty > 0 required)');
    }
    const amount = +(qty * rate).toFixed(2);
    total += amount;
    return {
      stock_item_id: i.stock_item_id,
      item_name: nz(i.item_name),
      qty,
      unit: nz(i.unit),
      rate,
      is_free_sample: i.is_free_sample === undefined ? 1 : toBool(i.is_free_sample),
      amount,
    };
  });
  return { clean, total: +total.toFixed(2) };
}

async function insertItems(conn, demoId, cleanItems) {
  const values = cleanItems.map((i) => [
    demoId, i.stock_item_id, i.item_name, i.qty, i.unit, i.rate, i.is_free_sample, i.amount,
  ]);
  await conn.query(
    `INSERT INTO demo_request_items
      (demo_id, stock_item_id, item_name, qty, unit, rate, is_free_sample, amount)
     VALUES ?`,
    [values]
  );
}

// ------------------------------------------------------------------- create
function calcSingleItem(product) {
  if (!product || !product.stock_item_id) {
    throw new HttpError(400, 'A product is required');
  }
  const qty = Number(product.qty);
  const rate = Number(product.rate || 0);
  if (!(qty > 0) || rate < 0) {
    throw new HttpError(400, 'Invalid product (stock_item_id, qty > 0 required)');
  }
  const isFree = product.is_free_sample === undefined ? 1 : toBool(product.is_free_sample);
  const amount = isFree ? 0 : +(qty * rate).toFixed(2);
  return {
    clean: {
      stock_item_id: product.stock_item_id,
      item_name: nz(product.item_name),
      qty,
      unit: nz(product.unit),
      rate,
      is_free_sample: isFree,
      amount,
    },
    total: amount,
  };
}

// ---------------------------------------------- NEW (Package G): several products
// products: [{ demo_item_id?, stock_item_id, item_name, qty, unit, rate, is_free_sample }]
function calcProducts(products) {
  if (!Array.isArray(products) || products.length === 0) {
    throw new HttpError(400, 'At least one product is required');
  }
  const seen = new Set();
  let total = 0;
  const clean = products.map((p) => {
    const { clean: c } = calcSingleItem(p);
    const key = String(c.stock_item_id);
    if (seen.has(key)) throw new HttpError(400, `${c.item_name || 'The same product'} is added more than once`);
    seen.add(key);
    total += c.amount;
    return { ...c, demo_item_id: p && p.demo_item_id ? Number(p.demo_item_id) : null };
  });
  return { clean, total: +total.toFixed(2) };
}

// Sets every product's unit to its base unit and returns the demo crop.
// CHANGED (21 Dec 2026): products of one demo may belong to different crops (or have no crop).
// Each product keeps its own crop (its stock item's crop); the demo's crop is the FIRST product's
// crop (used by the result forms). enforceSameCrop is kept only so older callers still work; it
// no longer refuses anything.
// eslint-disable-next-line no-unused-vars
async function prepareProductStock(conn, clean, { enforceSameCrop = false } = {}) {
  const ids = clean.map((c) => c.stock_item_id);
  const [rows] = await conn.query(
    `SELECT si.id, si.item_name, si.crop_id, u.symbol AS base_unit
       FROM stock_items si LEFT JOIN units u ON u.id = si.unit_id WHERE si.id IN (?)`,
    [ids]
  );
  const byId = new Map(rows.map((r) => [String(r.id), r]));
  for (const c of clean) {
    const s = byId.get(String(c.stock_item_id));
    if (!s) throw new HttpError(404, 'Selected stock item was not found');
    // CHANGED (stock-ledger): the demo quantity is always in the item's base unit
    if (s.base_unit) c.unit = s.base_unit;
    if (!c.item_name) c.item_name = s.item_name || null;
    c.crop_id = s.crop_id == null ? null : Number(s.crop_id);
  }
  return clean[0].crop_id;
}

// CHANGED (22 Dec 2026): result_crop_id = the crop of this product's Result 2 / 3 (its stock
// item's crop; NULL when the stock item has none — the employee then chooses it at Result 2)
async function insertItem(conn, demoId, i) {
  const [r] = await conn.query(
    `INSERT INTO demo_request_items
      (demo_id, stock_item_id, item_name, qty, unit, rate, is_free_sample, amount, result_crop_id)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    [demoId, i.stock_item_id, i.item_name, i.qty, i.unit, i.rate, i.is_free_sample, i.amount, i.crop_id == null ? null : i.crop_id]
  );
  return r.insertId;
}

async function getItemRows(conn, demoId) {
  const [rows] = await conn.query(
    `SELECT id, stock_item_id, item_name, qty, unit, rate, is_free_sample, amount,
            stock_godown_id, stock_batch_no, stock_issued_qty, stock_issued_at, result_crop_id
       FROM demo_request_items WHERE demo_id = ? ORDER BY id`,
    [demoId]
  );
  return rows;
}

/**
 * Edit the demo's products IN PLACE (rows keep their id, so customer quantities and issued
 * stock stay linked). A row is matched by demo_item_id, otherwise by stock item.
 * opts.stockIssued: once stock is issued, products can't be added, removed or swapped.
 * Returns { total, items, changes: [text] }
 */
async function syncProducts(conn, demoId, products, { stockIssued = false } = {}) {
  const { clean, total } = calcProducts(products);
  const existing = await getItemRows(conn, demoId);
  const byId = new Map(existing.map((e) => [Number(e.id), e]));
  const used = new Set();

  // pair each incoming product with an existing row
  for (const c of clean) {
    if (c.demo_item_id) {
      if (!byId.has(c.demo_item_id)) throw new HttpError(400, `Product row ${c.demo_item_id} is not part of this demo`);
      if (used.has(c.demo_item_id)) throw new HttpError(400, `Product row ${c.demo_item_id} is listed more than once`);
      used.add(c.demo_item_id);
    }
  }
  for (const c of clean) {
    if (c.demo_item_id) continue;
    const match = existing.find((e) => !used.has(Number(e.id)) && String(e.stock_item_id) === String(c.stock_item_id));
    if (match) { c.demo_item_id = Number(match.id); used.add(Number(match.id)); }
  }
  const removed = existing.filter((e) => !used.has(Number(e.id)));
  const added = clean.filter((c) => !c.demo_item_id);
  const swapped = clean.filter((c) => c.demo_item_id && String(byId.get(c.demo_item_id).stock_item_id) !== String(c.stock_item_id));

  if (stockIssued && (removed.length || added.length || swapped.length)) {
    throw new HttpError(400, 'Stock was already issued for this demo, so products cannot be added, removed or changed');
  }
  if (removed.some((e) => e.stock_issued_at)) {
    throw new HttpError(400, 'Stock was already issued for this product, so it cannot be removed');
  }
  // NEW (22 Dec 2026): a product with results (or field tracks) keeps its row and its stock item,
  // so its results can never be lost or moved to another product
  const progress = require('./demoProgress.model');
  for (const e of removed) {
    if (await progress.itemHasResults(conn, e.id)) {
      throw new HttpError(400, `Results are recorded for ${e.item_name || 'this product'}, so it cannot be removed`);
    }
  }
  for (const c of swapped) {
    if (await progress.itemHasResults(conn, c.demo_item_id)) {
      const before = byId.get(c.demo_item_id);
      throw new HttpError(400, `Results are recorded for ${before.item_name || 'this product'}, so it cannot be changed to another stock item`);
    }
  }

  // CHANGED (21 Dec 2026): products never change the Demo Crop (chosen separately, see
  // setDemoCropOnEdit); each product keeps its own crop from its stock item
  await prepareProductStock(conn, clean);

  await ensureAllocRows(conn, demoId);
  const changes = [];
  for (const e of removed) {
    // demo_customer_item_allocations also cascades on this FK; deleted explicitly to be clear
    await conn.query('DELETE FROM demo_customer_item_allocations WHERE demo_item_id = ? AND demo_id = ?', [e.id, demoId]);
    await conn.query('DELETE FROM demo_request_items WHERE id = ? AND demo_id = ?', [e.id, demoId]);
    changes.push(`product removed: ${e.item_name || e.stock_item_id}`);
  }
  for (const c of clean) {
    if (c.demo_item_id) {
      const before = byId.get(c.demo_item_id);
      await conn.query(
        `UPDATE demo_request_items
            SET stock_item_id = ?, item_name = ?, qty = ?, unit = ?, rate = ?, is_free_sample = ?, amount = ?
          WHERE id = ? AND demo_id = ?`,
        [c.stock_item_id, c.item_name, c.qty, c.unit, c.rate, c.is_free_sample, c.amount, c.demo_item_id, demoId]
      );
      if (String(before.stock_item_id) !== String(c.stock_item_id)) {
        // NEW (22 Dec 2026): another stock item (no results yet): its crop becomes the result crop
        await conn.query('UPDATE demo_request_items SET result_crop_id = ? WHERE id = ? AND demo_id = ?', [c.crop_id == null ? null : c.crop_id, c.demo_item_id, demoId]);
        changes.push(`product ${before.item_name || before.stock_item_id} -> ${c.item_name || c.stock_item_id}`);
      }
      if (Number(before.qty) !== Number(c.qty)) changes.push(`${c.item_name || 'product'} qty ${Number(before.qty)} -> ${c.qty}`);
    } else {
      c.demo_item_id = await insertItem(conn, demoId, c);
      changes.push(`product added: ${c.item_name || c.stock_item_id} (${c.qty} ${c.unit || ''})`.replace(' )', ')'));
    }
  }
  await conn.query('UPDATE demo_requests SET total_value = ? WHERE id = ?', [total, demoId]);
  // NEW (22 Dec 2026): demo_requests.crop_id follows the first product's result crop
  if (removed.length || added.length || swapped.length) await progress.syncDemoCrop(conn, demoId);
  if (removed.length) await refreshCustomerTotals(conn, demoId);
  return { total, items: await getItemRows(conn, demoId), changes };
}

// ---------------------------------------------- NEW (21 Dec 2026): the Demo Crop
// demo_requests.crop_id = the Demo Crop: it controls the result forms (crop-growth fields of
// Result 2 / 3). It is chosen on the form, separately from the products' own crops.
async function requireActiveCrop(conn, raw) {
  const id = Number(raw);
  if (raw === undefined || raw === null || raw === '' || !Number.isInteger(id) || id <= 0) {
    throw new HttpError(400, 'Select the Demo Crop');
  }
  const [[crop]] = await conn.query('SELECT id FROM crops WHERE id = ? AND is_active = 1', [id]);
  if (!crop) throw new HttpError(400, 'The selected Demo Crop is not an active crop');
  return id;
}

// Change of the Demo Crop on edit — the same rules as the result screen (demoResult.setDemoCrop):
// once a crop is set only an approver may change it, and never after growth values are recorded.
// Returns a change text, or null when nothing changed.
async function setDemoCropOnEdit(conn, demo, raw, { approver }) {
  if (raw === undefined) return null;
  const cropId = await requireActiveCrop(conn, raw);
  if (demo.crop_id && Number(demo.crop_id) === cropId) return null;
  if (demo.crop_id && !approver) throw new HttpError(400, 'The Demo Crop is already set. Ask an approver to change it.');
  const [[{ cnt }]] = await conn.query(
    `SELECT COUNT(*) AS cnt FROM demo_result_growth_values v
       JOIN demo_results r ON r.id = v.demo_result_id
      WHERE r.demo_id = ?`,
    [demo.id]
  );
  if (demo.crop_id && cnt > 0) throw new HttpError(400, 'Growth values are already recorded for the current Demo Crop, so it cannot be changed');
  await conn.query('UPDATE demo_requests SET crop_id = ? WHERE id = ?', [cropId, demo.id]);
  const [[names]] = await conn.query('SELECT (SELECT crop_name FROM crops WHERE id = ?) AS old_name, (SELECT crop_name FROM crops WHERE id = ?) AS new_name', [demo.crop_id || 0, cropId]);
  return `Demo Crop ${names.old_name || 'none'} -> ${names.new_name}`;
}

// One product per demo. Customer allocation lives in demo_request_customers
// (see demoCustomer.model.js) — party_id/party_type are no longer stored
// directly on demo_requests.
// CHANGED (Package G): b.products (several products); b.product still works.
// CHANGED (21 Dec 2026): products may be of different crops. The Demo Crop is chosen by the user
// (b.demo_crop_id, required, an active crop) and controls the result forms; it is never taken
// from a product.
// CHANGED (22 Dec 2026, product-wise results): there is no separate Demo Crop any more. Each
// product keeps its own crop (demo_request_items.result_crop_id = its stock item's crop) for its
// own results; demo_requests.crop_id = the first product's crop (older screens and list filters).
// A demo_crop_id sent by an older app is ignored.
async function insertDemo(conn, b, userId) {
  const products = Array.isArray(b.products) ? b.products : [b.product];
  const { clean: list, total } = calcProducts(products);
  await prepareProductStock(conn, list);
  const clean = list[0];
  const stock = { crop_id: clean.crop_id == null ? null : clean.crop_id };

  const [r] = await conn.query(
    `INSERT INTO demo_requests
      (demo_type, is_distributor_sponsored,
       distributor_ledger_id, distributor_name, distributor_contact, sponsorship_share_pct,
       village, district, land_area, land_unit, soil_type, irrigation_type, sowing_date,
       expected_result_date, followup_reminder_date, field_officer_id, narration,
       crop_id, total_value, status, created_by)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'PENDING_APPROVAL', ?)`,
    [
      b.demo_type, toBool(b.is_distributor_sponsored),
      nz(b.distributor_ledger_id), nz(b.distributor_name),
      nz(b.distributor_contact), nz(b.sponsorship_share_pct),
      nz(b.village), nz(b.district), nz(b.land_area), nz(b.land_unit),
      nz(b.soil_type), nz(b.irrigation_type), nz(b.sowing_date),
      nz(b.expected_result_date), nz(b.followup_reminder_date),
      nz(b.field_officer_id), nz(b.narration),
      stock.crop_id || null, total, userId,
    ]
  );
  const demoId = r.insertId;
  const demoNo = `DEMO-${new Date().getFullYear()}-${String(demoId).padStart(2, '0')}`;
  await conn.query('UPDATE demo_requests SET demo_no = ? WHERE id = ?', [demoNo, demoId]);
  for (const it of list) it.demo_item_id = await insertItem(conn, demoId, it);
  const items = list.map((it) => ({ id: it.demo_item_id, stock_item_id: it.stock_item_id, item_name: it.item_name, qty: it.qty, unit: it.unit }));
  return { demoId, demoNo, total, productQty: clean.qty, items };
}

// One demo = one product row. Used by updateDemo when admin/owner changes
// the product itself.
// CHANGED (Package G): changes the FIRST product row in place (it no longer deletes and
// re-inserts the rows, which would drop the customer quantities). Other products are kept.
async function replaceSingleItem(conn, demoId, product, opts = {}) {
  const existing = await getItemRows(conn, demoId);
  const rest = existing.slice(1).map((e) => ({
    demo_item_id: e.id, stock_item_id: e.stock_item_id, item_name: e.item_name, qty: e.qty,
    unit: e.unit, rate: e.rate, is_free_sample: e.is_free_sample,
  }));
  const first = existing.length && !(product && product.demo_item_id) ? { ...product, demo_item_id: existing[0].id } : product;
  const r = await syncProducts(conn, demoId, [first, ...rest], opts);
  return { total: r.total, qty: Number(r.items[0].qty), items: r.items, changes: r.changes };
}

// ------------------------------------- NEW (Package G): customer quantity per product
// demo_customer_item_allocations holds each customer's quantity for each product row.
// demo_request_customers.allocated_qty is kept = the customer's total over all products
// (older screens, results and reports read it).

// raw: [{ demo_item_id? | stock_item_id?, allocated_qty }] -> null when not sent
function parseItemAllocs(raw) {
  if (raw === undefined || raw === null) return null;
  let list = raw;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch { throw new HttpError(400, 'item_allocations must be valid JSON'); }
  }
  if (!Array.isArray(list)) throw new HttpError(400, 'Product quantities must be a list');
  return list.map((a) => ({
    demo_item_id: a && a.demo_item_id ? Number(a.demo_item_id) : null,
    stock_item_id: a && a.stock_item_id ? Number(a.stock_item_id) : null,
    allocated_qty: toQty(a ? a.allocated_qty : null),
  }));
}

const itemLabel = (it) => it.item_name || `item ${it.stock_item_id}`;

// [{demo_item_id|stock_item_id, allocated_qty}] -> Map demo_item_id -> qty
function resolveItemAllocs(items, allocs) {
  const out = new Map();
  for (const a of allocs) {
    const it = a.demo_item_id
      ? items.find((i) => Number(i.id) === a.demo_item_id)
      : items.find((i) => String(i.stock_item_id) === String(a.stock_item_id));
    if (!it) throw new HttpError(400, 'A customer quantity refers to a product that is not on this demo');
    if (out.has(Number(it.id))) throw new HttpError(400, `${itemLabel(it)} has two quantities for the same customer`);
    out.set(Number(it.id), a.allocated_qty);
  }
  return out;
}

// A customer saved by the code BEFORE Package G (after the migration ran) has its quantity only
// in demo_request_customers.allocated_qty. Reads count it on the first product (the product the
// older code meant); edits first write it as a real row (ensureAllocRows) — the same rule the
// migration's backfill used.
async function getAllocRows(conn, demoId) {
  const [rows] = await conn.query(
    'SELECT id, demo_customer_id, demo_item_id, allocated_qty FROM demo_customer_item_allocations WHERE demo_id = ?',
    [demoId]
  );
  const [[first]] = await conn.query('SELECT MIN(id) AS id FROM demo_request_items WHERE demo_id = ?', [demoId]);
  if (!first || !first.id) return rows;
  const withRows = new Set(rows.map((r) => Number(r.demo_customer_id)));
  const [custs] = await conn.query('SELECT id, allocated_qty FROM demo_request_customers WHERE demo_id = ?', [demoId]);
  for (const c of custs) {
    if (withRows.has(Number(c.id))) continue;
    rows.push({ id: null, demo_customer_id: Number(c.id), demo_item_id: Number(first.id), allocated_qty: c.allocated_qty, virtual: true });
  }
  return rows;
}

// writes the rows getAllocRows only counts (customers saved by the older code). Idempotent.
// skipCustomerIds: customers whose quantities the same request is writing now
async function ensureAllocRows(conn, demoId, skipCustomerIds = []) {
  const skip = new Set(skipCustomerIds.map(Number));
  const virtualRows = (await getAllocRows(conn, demoId)).filter((r) => r.virtual && !skip.has(Number(r.demo_customer_id)));
  for (const v of virtualRows) {
    await conn.query(
      `INSERT INTO demo_customer_item_allocations (demo_id, demo_customer_id, demo_item_id, allocated_qty, created_by)
       VALUES (?,?,?,?,NULL)`,
      [demoId, v.demo_customer_id, v.demo_item_id, v.allocated_qty == null ? null : Number(v.allocated_qty)]
    );
  }
  return virtualRows.length;
}

// customer total = sum of its product quantities (NULL when nothing is allocated)
async function refreshCustomerTotals(conn, demoId, customerIds = null) {
  const [rows] = await conn.query(
    `SELECT demo_customer_id, SUM(allocated_qty) AS total, COUNT(allocated_qty) AS n
       FROM demo_customer_item_allocations WHERE demo_id = ? GROUP BY demo_customer_id`,
    [demoId]
  );
  const totals = new Map(rows.map((r) => [Number(r.demo_customer_id), Number(r.n) ? +Number(r.total).toFixed(2) : null]));
  const [custs] = await conn.query('SELECT id FROM demo_request_customers WHERE demo_id = ?', [demoId]);
  for (const c of custs) {
    const id = Number(c.id);
    if (customerIds && !customerIds.includes(id)) continue;
    await conn.query(
      'UPDATE demo_request_customers SET allocated_qty = ? WHERE id = ? AND demo_id = ?',
      [totals.has(id) ? totals.get(id) : null, id, demoId]
    );
  }
}

// write the quantities of ONE customer (only the products given; others are kept)
// returns the number of product quantities that changed
async function writeCustomerItems(conn, demoId, customerId, qtyByItem, existingRows, userId) {
  let changed = 0;
  for (const [itemId, qty] of qtyByItem) {
    const row = existingRows.find((r) => Number(r.demo_customer_id) === Number(customerId) && Number(r.demo_item_id) === itemId);
    if (row) {
      const before = row.allocated_qty == null ? null : Number(row.allocated_qty);
      if (before !== qty) {
        await conn.query('UPDATE demo_customer_item_allocations SET allocated_qty = ? WHERE id = ?', [qty, row.id]);
        row.allocated_qty = qty;
        changed += 1;
      }
    } else if (qty !== null) {
      // a blank quantity of a product the customer has no row for stays without a row
      const [r] = await conn.query(
        `INSERT INTO demo_customer_item_allocations (demo_id, demo_customer_id, demo_item_id, allocated_qty, created_by)
         VALUES (?,?,?,?,?)`,
        [demoId, customerId, itemId, qty, userId || null]
      );
      existingRows.push({ id: r.insertId, demo_customer_id: customerId, demo_item_id: itemId, allocated_qty: qty });
      changed += 1;
    }
  }
  return changed;
}

// After insertDemoCustomers / mergeDemoCustomers: rows[i] was saved as customerIds[i].
// Each row carries item_allocs (per product) or the older allocated_qty (= first product).
async function saveRowAllocations(conn, demoId, rows, customerIds, userId) {
  const items = await getItemRows(conn, demoId);
  if (!items.length) return 0;
  await ensureAllocRows(conn, demoId, customerIds.filter(Boolean));
  const existing = (await getAllocRows(conn, demoId)).filter((r) => !r.virtual); // stored rows only
  let changed = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const cid = Number(customerIds[i]);
    if (!cid) continue;
    const qtyByItem = r.item_allocs
      ? resolveItemAllocs(items, r.item_allocs)
      : new Map([[Number(items[0].id), r.allocated_qty === undefined ? null : r.allocated_qty]]);
    changed += await writeCustomerItems(conn, demoId, cid, qtyByItem, existing, userId);
  }
  await refreshCustomerTotals(conn, demoId, customerIds.map(Number).filter(Boolean));
  return changed;
}

/**
 * Per product: allocated to active customers <= requested quantity.
 * Returns { requested_qty, allocated_qty, remaining_qty, items: [...] } (totals over all products,
 * the same keys the screens already read). throwOnExcess=false only reports.
 */
async function allocationSummary(conn, demoId, { throwOnExcess = true } = {}) {
  const items = await getItemRows(conn, demoId);
  const [activeRows] = await conn.query('SELECT id FROM demo_request_customers WHERE demo_id = ? AND is_removed = 0', [demoId]);
  const active = new Set(activeRows.map((r) => Number(r.id)));
  const byItem = new Map();
  for (const a of await getAllocRows(conn, demoId)) {
    if (!active.has(Number(a.demo_customer_id))) continue;
    const k = Number(a.demo_item_id);
    byItem.set(k, (byItem.get(k) || 0) + (Number(a.allocated_qty) || 0));
  }
  const out = items.map((it) => {
    const requested = Number(it.qty) || 0;
    const allocated = +(byItem.get(Number(it.id)) || 0).toFixed(2);
    return {
      demo_item_id: Number(it.id), stock_item_id: Number(it.stock_item_id), item_name: it.item_name, unit: it.unit,
      requested_qty: requested, allocated_qty: allocated, remaining_qty: +(requested - allocated).toFixed(2),
    };
  });
  if (throwOnExcess) {
    const over = out.find((o) => o.allocated_qty > o.requested_qty + 1e-9);
    if (over) {
      throw new HttpError(400, `Total allocated quantity of ${over.item_name || 'a product'} (${over.allocated_qty}) exceeds its requested quantity (${over.requested_qty})`);
    }
  }
  const requested = +out.reduce((s, o) => s + o.requested_qty, 0).toFixed(2);
  const allocated = +out.reduce((s, o) => s + o.allocated_qty, 0).toFixed(2);
  return { requested_qty: requested, allocated_qty: allocated, remaining_qty: +(requested - allocated).toFixed(2), items: out };
}

// rows of demo_request_customers -> each gets item_allocations [{demo_item_id, allocated_qty}]
function attachItemAllocations(customers, allocRows) {
  const byCust = new Map();
  for (const a of allocRows) {
    const k = Number(a.demo_customer_id);
    if (!byCust.has(k)) byCust.set(k, []);
    byCust.get(k).push({ demo_item_id: Number(a.demo_item_id), allocated_qty: a.allocated_qty == null ? null : Number(a.allocated_qty) });
  }
  return customers.map((c) => ({ ...c, item_allocations: byCust.get(Number(c.id)) || [] }));
}

async function getSingleItemQty(demoId) {
  const [[row]] = await db.query(
    'SELECT qty FROM demo_request_items WHERE demo_id = ? ORDER BY id LIMIT 1',
    [demoId]
  );
  return row ? Number(row.qty) : 0;
}

// --------------------------------------------------------------------- edit
async function updateFields(conn, demoId, body) {
  const sets = [];
  const vals = [];
  for (const f of EDITABLE_FIELDS) {
    if (body[f] !== undefined) {
      sets.push(`${f} = ?`);
      vals.push(f === 'is_distributor_sponsored' ? toBool(body[f]) : nz(body[f]));
    }
  }
  // switch turned OFF -> wipe the sponsor details
  if (body.is_distributor_sponsored !== undefined && !toBool(body.is_distributor_sponsored)) {
    for (const f of ['distributor_name', 'distributor_contact', 'sponsorship_share_pct']) {
      if (!sets.some((s) => s.startsWith(`${f} =`))) { sets.push(`${f} = NULL`); }
    }
  }
  if (sets.length) {
    await conn.query(`UPDATE demo_requests SET ${sets.join(', ')} WHERE id = ?`, [...vals, demoId]);
  }
}

async function replaceItems(conn, demoId, items) {
  const { clean, total } = calcItems(items);
  await conn.query('DELETE FROM demo_request_items WHERE demo_id = ?', [demoId]);
  await insertItems(conn, demoId, clean);
  await conn.query('UPDATE demo_requests SET total_value = ? WHERE id = ?', [total, demoId]);
}

// ------------------------------------------------------- files (MinIO)
// DB stores only the MinIO object_path. GET APIs turn it into a presigned URL.
const PROOF_FIELDS = { farm_image: 'FARM_IMAGE', consent_doc: 'CONSENT_DOC' };

// Uploads happen first; the DB insert (saveProofs) follows inside the transaction.
async function uploadProofs(files) {
  const uploaded = [];
  if (!files) return uploaded;
  for (const [field, type] of Object.entries(PROOF_FIELDS)) {
    const f = files[field] && files[field][0];
    if (!f) continue;
    const { object_path } = await uploadFileToMinio(f, 'demo_proofs');
    uploaded.push({ type, object_path });
  }
  return uploaded;
}

async function uploadResultPhotos(files) {
  const paths = [];
  for (const f of files || []) {
    const { object_path } = await uploadFileToMinio(f, 'demo_results');
    paths.push(object_path);
  }
  return paths;
}

async function saveProofs(conn, demoId, uploaded, userId) {
  for (const { type, object_path } of uploaded || []) {
    // a newly uploaded file replaces the previous proof of the same type
    await conn.query('DELETE FROM demo_proofs WHERE demo_id = ? AND proof_type = ?', [demoId, type]);
    await conn.query(
      'INSERT INTO demo_proofs (demo_id, proof_type, file_path, uploaded_by) VALUES (?,?,?,?)',
      [demoId, type, object_path, userId]
    );
  }
}

async function signPath(objectPath) {
  if (!objectPath) return null;
  try {
    return await getPresignedUrl(objectPath); // default 1 hour
  } catch (e) {
    console.error('[demo presign]', objectPath, e.message);
    return null;
  }
}

// JSON column comes back parsed on MySQL, as a string on MariaDB
const parsePhotos = (v) => {
  if (!v) return [];
  if (typeof v === 'string') { try { return JSON.parse(v); } catch { return []; } }
  return v;
};

// --------------------------------------------------------------------- misc
async function log(conn, demoId, userId, action, remarks = null) {
  await conn.query(
    'INSERT INTO demo_activity_log (demo_id, action, acted_by, remarks) VALUES (?,?,?,?)',
    [demoId, action, userId, remarks]
  );
}

async function getDemoFull(conn, id) {
  const [rows] = await conn.query(
    `SELECT d.*, p.${PARTY_NAME_COL} AS party_name,
            cr.crop_name AS crop_name,
            cu.name AS created_by_name, fo.name AS field_officer_name,
            fm.name AS field_officer_manager_name,
            au.name AS approved_by_name
       FROM demo_requests d
       LEFT JOIN ${PARTY_TABLE} p ON p.id = d.party_id
       LEFT JOIN crops cr ON cr.id = d.crop_id
       LEFT JOIN users cu ON cu.id = d.created_by
       LEFT JOIN users fo ON fo.id = d.field_officer_id
       LEFT JOIN users fm ON fm.id = fo.reporting_under
       LEFT JOIN users au ON au.id = d.approved_by
      WHERE d.id = ?`,
    [id]
  );
  if (!rows.length) return null;
  const demo = rows[0];

  // items now carry the crop of their stock item (each product its own crop)
  // CHANGED (22 Dec 2026): result_crop_* = the crop of this product's results (Result 2 / 3)
  const [items] = await conn.query(
    `SELECT i.*, s.crop_id, c.crop_name, rc.crop_name AS result_crop_name
       FROM demo_request_items i
       LEFT JOIN stock_items s ON s.id = i.stock_item_id
       LEFT JOIN crops c ON c.id = s.crop_id
       LEFT JOIN crops rc ON rc.id = i.result_crop_id
      WHERE i.demo_id = ?
      ORDER BY i.id`,
    [id]
  );

  // mapped customers (active ones for the allocation table, removed ones only to name old results)
  const allCustomers = await getDemoCustomers(id, { includeRemoved: true });
  const nameById = new Map(allCustomers.map((c) => [c.id, c.party_name]));
  // NEW (Package G): each customer's quantity per product, and each product's customers
  const allocRows = await getAllocRows(conn, id);
  const customers = attachItemAllocations(allCustomers
    .filter((c) => !c.is_removed)
    .map((c) => ({ ...c, parent_name: c.parent_customer_id ? nameById.get(c.parent_customer_id) || null : null })), allocRows);
  const activeIds = new Set(customers.map((c) => Number(c.id)));
  for (const it of items) {
    const mine = allocRows.filter((a) => Number(a.demo_item_id) === Number(it.id) && activeIds.has(Number(a.demo_customer_id)));
    it.allocations = mine.map((a) => ({ demo_customer_id: Number(a.demo_customer_id), allocated_qty: a.allocated_qty == null ? null : Number(a.allocated_qty) }));
    it.allocated_total = +mine.reduce((s, a) => s + (Number(a.allocated_qty) || 0), 0).toFixed(2);
  }

  const [proofRows] = await conn.query('SELECT * FROM demo_proofs WHERE demo_id = ?', [id]);

  // NEW (22 Dec 2026): each customer's progress per product
  const progress = require('./demoProgress.model');
  const progItems = await progress.demoItems(conn, id);
  for (const c of customers) {
    c.product_progress = await progress.customerProducts(conn, id, c.id, { items: progItems, cust: c });
  }

  // CHANGED (22 Dec 2026): each result carries its product and the crop it was recorded with
  const [resultRows] = await conn.query(
    `SELECT r.*, u.name AS submitted_by_name, ri.item_name, rcr.crop_name AS result_crop_name
       FROM demo_results r
       LEFT JOIN users u ON u.id = r.created_by
       LEFT JOIN demo_request_items ri ON ri.id = r.demo_item_id
       LEFT JOIN crops rcr ON rcr.id = r.crop_id
      WHERE r.demo_id = ?
      ORDER BY r.demo_request_customer_id, r.demo_item_id, r.result_no`,
    [id]
  );

  // dynamic crop-growth values (result 2 and 3)
  const growthByResult = {};
  if (resultRows.length) {
    const [gv] = await conn.query(
      `SELECT v.demo_result_id, v.field_value, f.field_name, f.input_type,
              COALESCE(fm.unit_override, f.default_unit) AS unit
         FROM demo_result_growth_values v
         JOIN crop_growth_field_mapping fm ON fm.id = v.crop_growth_field_mapping_id
         JOIN crop_growth_fields f ON f.id = fm.field_id
        WHERE v.demo_result_id IN (?)
        ORDER BY fm.display_order ASC, fm.id ASC`,
      [resultRows.map((r) => r.id)]
    );
    for (const g of gv) {
      if (!growthByResult[g.demo_result_id]) growthByResult[g.demo_result_id] = [];
      growthByResult[g.demo_result_id].push(g);
    }
  }

  const proofs = await Promise.all(
    proofRows.map(async (pr) => ({ ...pr, file_url: await signPath(pr.file_path) }))
  );
  const results = await Promise.all(
    resultRows.map(async (r) => {
      const photos = parsePhotos(r.photos);
      return {
        ...r,
        photos,
        photo_urls: await Promise.all(photos.map(signPath)),
        customer_name: nameById.get(r.demo_request_customer_id) || null,
        growth_values: growthByResult[r.id] || [],
      };
    })
  );
  const [activity] = await conn.query(
    `SELECT l.*, u.name AS acted_by_name
       FROM demo_activity_log l LEFT JOIN users u ON u.id = l.acted_by
      WHERE l.demo_id = ? ORDER BY l.id`,
    [id]
  );
  // NEW (21 Dec 2026): demo_crop_* = the Demo Crop (result forms); items[].crop_* = each product's own crop
  return { ...demo, demo_crop_id: demo.crop_id || null, demo_crop_name: demo.crop_name || null, items, customers, proofs, results, activity, max_results: MAX_RESULTS };
}

// async function getDemoFull(conn, id) {
//   const [rows] = await conn.query(
//   `SELECT d.*, p.${PARTY_NAME_COL} AS party_name,
//             cu.name AS created_by_name, fo.name AS field_officer_name,
//             fm.name AS field_officer_manager_name,
//             au.name AS approved_by_name
//        FROM demo_requests d
//        LEFT JOIN ${PARTY_TABLE} p ON p.id = d.party_id
//        LEFT JOIN users cu ON cu.id = d.created_by
//        LEFT JOIN users fo ON fo.id = d.field_officer_id
//        LEFT JOIN users fm ON fm.id = fo.reporting_under
//        LEFT JOIN users au ON au.id = d.approved_by
//       WHERE d.id = ?`,
//     [id]
//   );
//   if (!rows.length) return null;
//   const demo = rows[0];
//   const [items] = await conn.query('SELECT * FROM demo_request_items WHERE demo_id = ?', [id]);
//   const [proofRows] = await conn.query('SELECT * FROM demo_proofs WHERE demo_id = ?', [id]);

//    const [resultRows] = await conn.query(
//     `SELECT r.*, u.name AS submitted_by_name
//        FROM demo_results r
//        LEFT JOIN users u ON u.id = r.created_by
//       WHERE r.demo_id = ?
//       ORDER BY r.result_no`,
//     [id]
//   );
//   const proofs = await Promise.all(
//     proofRows.map(async (pr) => ({ ...pr, file_url: await signPath(pr.file_path) }))
//   );
//   const results = await Promise.all(
//     resultRows.map(async (r) => {
//       const photos = parsePhotos(r.photos);
//       return { ...r, photos, photo_urls: await Promise.all(photos.map(signPath)) };
//     })
//   );
//   const [activity] = await conn.query(
//     `SELECT l.*, u.name AS acted_by_name
//        FROM demo_activity_log l LEFT JOIN users u ON u.id = l.acted_by
//       WHERE l.demo_id = ? ORDER BY l.id`,
//     [id]
//   );
//   return { ...demo, items, proofs, results, activity, max_results: MAX_RESULTS };
// }

async function getFieldOfficers(conn) {
  const [rows] = await conn.query(
    `SELECT u.id, u.name, m.name AS manager_name
       FROM users u
       LEFT JOIN users m ON m.id = u.reporting_under
      WHERE u.is_active = 1
      ORDER BY u.name`
  );
  return rows;
}

async function getPartyDropdown(conn) {
  const [rows] = await conn.query(
    `SELECT id, ${PARTY_NAME_COL} AS name FROM ${PARTY_TABLE} ORDER BY ${PARTY_NAME_COL}`
  );
  return rows;
}

// ---------------------------------------------------------- result helpers
async function attachPhotoUrls(row) {
  const photos = parsePhotos(row.photos);
  return { ...row, photos, photo_urls: await Promise.all(photos.map(signPath)) };
}

// Employee side: approved demos that still have result slots left,
// limited to demos the employee created or is assigned to.
async function getMyApprovedDemos(conn, userId, { partyId = null, search = '', page = 1, limit = 50 } = {}) {
  const where = [
    'd.status IN (?)',
    'd.results_count < ?',
    '(d.created_by = ? OR d.field_officer_id = ?)',
  ];
  const vals = [RESULT_ELIGIBLE_STATUSES, MAX_RESULTS, userId, userId];

  if (partyId) { where.push('d.party_id = ?'); vals.push(partyId); }
  if (search) {
    where.push(`(d.demo_no LIKE ? OR p.${PARTY_NAME_COL} LIKE ?)`);
    vals.push(`%${search}%`, `%${search}%`);
  }

  const lim = Math.min(Number(limit) || 50, 100);
  const off = (Math.max(Number(page), 1) - 1) * lim;

  const [rows] = await conn.query(
    `SELECT d.id, d.demo_no, d.party_id, p.${PARTY_NAME_COL} AS party_name, d.demo_type,
            d.village, d.district, d.total_value, d.status,
            d.results_count, d.results_count + 1 AS next_result_no,
            d.sowing_date, d.expected_result_date, d.followup_reminder_date, d.approved_at,
            fo.name AS field_officer_name, ap.name AS approved_by_name,
            (SELECT COUNT(*) FROM demo_request_items i WHERE i.demo_id = d.id) AS item_count,
            (SELECT MAX(r.result_date) FROM demo_results r WHERE r.demo_id = d.id) AS last_result_date
       FROM demo_requests d
       LEFT JOIN ${PARTY_TABLE} p ON p.id = d.party_id
       LEFT JOIN users fo ON fo.id = d.field_officer_id
       LEFT JOIN users ap ON ap.id = d.approved_by
      WHERE ${where.join(' AND ')}
      ORDER BY (d.followup_reminder_date IS NULL), d.followup_reminder_date ASC, d.approved_at DESC
      LIMIT ? OFFSET ?`,
    [...vals, lim, off]
  );
  return rows;
}

// All results of one demo (with signed photo URLs)
async function getResultsForDemo(conn, demoId) {
  // CHANGED (22 Dec 2026): each result carries its product and crop
  const [rows] = await conn.query(
    `SELECT r.*, u.name AS submitted_by_name, ri.item_name, rcr.crop_name AS result_crop_name
       FROM demo_results r
       LEFT JOIN users u ON u.id = r.created_by
       LEFT JOIN demo_request_items ri ON ri.id = r.demo_item_id
       LEFT JOIN crops rcr ON rcr.id = r.crop_id
      WHERE r.demo_id = ?
      ORDER BY r.demo_request_customer_id, r.demo_item_id, r.result_no`,
    [demoId]
  );
  return Promise.all(rows.map(attachPhotoUrls));
}

// Admin side: results across all demos with filters + outcome summary
function buildResultFilters({ demoId, partyId, employeeId, outcome, from, to, search }) {
  const where = [];
  const vals = [];
  if (demoId)     { where.push('r.demo_id = ?');      vals.push(demoId); }
  if (partyId)    { where.push('COALESCE(dc.party_id, d.party_id) = ?'); vals.push(partyId); }
  if (employeeId) { where.push('r.created_by = ?');   vals.push(employeeId); }
  if (outcome)    { where.push('r.outcome = ?');      vals.push(outcome); }
  if (from)       { where.push('r.result_date >= ?'); vals.push(from); }
  if (to)         { where.push('r.result_date <= ?'); vals.push(to); }
  if (search) {
    where.push(`(d.demo_no LIKE ? OR p.${PARTY_NAME_COL} LIKE ?)`);
    vals.push(`%${search}%`, `%${search}%`);
  }
  return { w: where.length ? `WHERE ${where.join(' AND ')}` : '', vals };
}

async function listAllResults(conn, filters, { page = 1, limit = 20 } = {}) {
  const { w, vals } = buildResultFilters(filters);
  const lim = Math.min(Number(limit) || 20, 100);
  const pg = Math.max(Number(page) || 1, 1);
  const off = (pg - 1) * lim;

  const fromJoin = `
      FROM demo_results r
      JOIN demo_requests d ON d.id = r.demo_id
      LEFT JOIN demo_request_customers dc ON dc.id = r.demo_request_customer_id
      LEFT JOIN ${PARTY_TABLE} p ON p.id = COALESCE(dc.party_id, d.party_id)`;

  const [rows] = await conn.query(
    `SELECT r.*, d.demo_no, d.demo_type, d.status AS demo_status, d.results_count,
            COALESCE(dc.party_id, d.party_id) AS party_id, dc.party_type,
            p.${PARTY_NAME_COL} AS party_name,
            COALESCE(r.crop_id, d.crop_id) AS crop_id, cr.crop_name,
            ri.item_name,
            d.field_officer_id, fo.name AS field_officer_name,
            u.name AS submitted_by_name
       ${fromJoin}
       LEFT JOIN crops cr ON cr.id = COALESCE(r.crop_id, d.crop_id)
       LEFT JOIN demo_request_items ri ON ri.id = r.demo_item_id
       LEFT JOIN users u  ON u.id  = r.created_by
       LEFT JOIN users fo ON fo.id = d.field_officer_id
       ${w}
      ORDER BY r.result_date DESC, r.id DESC
      LIMIT ? OFFSET ?`,
    [...vals, lim, off]
  );

  const [[s]] = await conn.query(
    `SELECT COUNT(*) AS total,
            SUM(r.outcome = 'POSITIVE') AS positive,
            SUM(r.outcome = 'NEUTRAL')  AS neutral,
            SUM(r.outcome = 'NEGATIVE') AS negative
       ${fromJoin}
       ${w}`,
    vals
  );

  return {
    rows: await Promise.all(rows.map(attachPhotoUrls)),
    summary: {
      total: Number(s.total) || 0,
      positive: Number(s.positive) || 0,
      neutral: Number(s.neutral) || 0,
      negative: Number(s.negative) || 0,
    },
    page: pg,
    limit: lim,
  };
}

// Demos waiting for THIS user's approval
async function pendingApprovalCount(conn, user) {
  if (await canApprove(conn, user)) {
    const [[r]] = await conn.query(
      "SELECT COUNT(*) AS cnt FROM demo_requests WHERE status = 'PENDING_APPROVAL'"
    );
    return r.cnt;
  }
  // reporting manager: only their team's demos, never their own
  const [[r]] = await conn.query(
    `SELECT COUNT(*) AS cnt
       FROM demo_requests d
      WHERE d.status = 'PENDING_APPROVAL'
        AND d.created_by <> ?
        AND (d.created_by IN (SELECT id FROM users WHERE reporting_under = ?)
          OR d.field_officer_id IN (SELECT id FROM users WHERE reporting_under = ?))`,
    [user.id, user.id, user.id]
  );
  return r.cnt;
}

// Once a demo is approved/rejected, its "new request" alerts are no longer actionable
async function clearSubmittedNotifications(demoId) {
  await db.query(
    `UPDATE demo_notifications
        SET is_read = 1, read_at = NOW()
      WHERE demo_id = ? AND type = 'DEMO_SUBMITTED' AND is_read = 0`,
    [demoId]
  );
}

async function getEligibleUnderDistributor(ledgerId, employeeId, isAdmin) {
  const ledger = await customerModel.getLedgerForEmployee(ledgerId, employeeId, isAdmin);
  if (!ledger) throw new HttpError(403, 'This distributor is not assigned to you');

  const [[row]] = await db.query('SELECT id, ledger_name FROM ledgers WHERE id = ?', [ledgerId]);
  if (!row) throw new HttpError(404, 'Distributor not found');

  const links = await customerModel.getDistributorLinks(ledgerId);

  const farmerMap = new Map();
  for (const f of links.farmers) farmerMap.set(f.id, f);
  for (const f of links.farmers_via_retailers) {
    if (!farmerMap.has(f.id)) farmerMap.set(f.id, f);
  }

  return {
    parent: { id: row.id, type: 'DISTRIBUTOR', name: row.ledger_name },
    retailers: links.retailers.map((r) => ({ id: r.id, name: r.name, firm_name: r.firm_name })),
    farmers: [...farmerMap.values()].map((f) => ({ id: f.id, name: f.name, firm_name: f.firm_name })),
  };
}

async function getEligibleUnderRetailer(retailerId, employeeId, isAdmin) {
  const retailer = await customerModel.getCustomerById(retailerId);
  if (!retailer || retailer.type !== 'retailer') throw new HttpError(400, 'Not a retailer');
  if (!(await customerModel.canManageCustomer(retailerId, employeeId, isAdmin))) {
    throw new HttpError(403, 'You cannot use this retailer');
  }

  const farmers = await customerModel.getLinkedFarmersForRetailer(retailerId);
  return {
    parent: { id: retailer.id, type: 'RETAILER', name: retailer.name },
    farmers: farmers.map((f) => ({ id: f.id, name: f.name, firm_name: f.firm_name })),
  };
}

// Last stage — no sub-customers, just confirms access.
async function getEligibleForFarmer(farmerId, employeeId, isAdmin) {
  const farmer = await customerModel.getCustomerById(farmerId);
  if (!farmer || farmer.type !== 'farmer') throw new HttpError(400, 'Not a farmer');
  if (!(await customerModel.canManageCustomer(farmerId, employeeId, isAdmin))) {
    throw new HttpError(403, 'You cannot use this farmer');
  }
  return { parent: { id: farmer.id, type: 'FARMER', name: farmer.name } };
}

// ============================================================
// SELECTION VALIDATION + INSERT (Parts 3-8, 13-17)
// ============================================================

function toQty(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new HttpError(400, 'Invalid allocated quantity');
  return n;
}

/**
 * selections: [
 *   { party_type: 'DISTRIBUTOR', ledger_id, allocated_qty?,
 *     sub_customers?: [{ party_type: 'RETAILER'|'FARMER', party_id, allocated_qty? }] },
 *   { party_type: 'RETAILER', party_id, allocated_qty?,
 *     sub_customers?: [{ party_type: 'FARMER', party_id, allocated_qty? }] },
 *   { party_type: 'FARMER', party_id, allocated_qty? },   // no sub_customers ever
 *   ... (multiple distributors / retailers / farmers all allowed)
 * ]
 *
 * Returns a flat array of rows ready for insertDemoCustomers, every one of
 * them already checked against the real mapping tables and the employee's
 * own access rights — nothing here trusts the client's party_type/party_id.
 */
async function resolveSelections(selections, employeeId, isAdmin) {
  if (!Array.isArray(selections) || selections.length === 0) {
    throw new HttpError(400, 'Select at least one distributor, retailer or farmer');
  }

  const rows = [];
  const seen = new Set();

  // CHANGED (Package G): rawItemAllocs = the customer's quantity per product (optional)
  const addRow = (partyType, partyId, isPrimary, allocatedQty, parentIndex, rawDetails, rawItemAllocs) => {
    const key = `${partyType}:${partyId}`;
    if (seen.has(key)) {
      throw new HttpError(400, `${partyType.toLowerCase()} ${partyId} is selected more than once`);
    }
    seen.add(key);
    rows.push({
      party_type: partyType, party_id: partyId, is_primary: isPrimary ? 1 : 0,
      allocated_qty: allocatedQty, parent_index: parentIndex,
      details: parseFieldDetails(rawDetails),
      item_allocs: parseItemAllocs(rawItemAllocs),
    });
    return rows.length - 1;
  };

  for (const sel of selections) {
    if (!sel || !PARTY_TYPES.includes(sel.party_type)) {
      throw new HttpError(400, `Invalid party_type: ${sel && sel.party_type}`);
    }

    if (sel.party_type === 'DISTRIBUTOR') {
      const ledgerId = Number(sel.ledger_id);
      if (!ledgerId) throw new HttpError(400, 'ledger_id is required for a distributor selection');

      // materialize (or reuse) the customers row for this ledger — same
      // function the visit-mapping flow already uses.
      const partyId = await customerModel.findOrCreateDistributorCustomer(ledgerId, employeeId);
      // const primaryIndex = addRow('DISTRIBUTOR', partyId, true, toQty(sel.allocated_qty), null);
      const primaryIndex = addRow('DISTRIBUTOR', partyId, true, toQty(sel.allocated_qty), null, sel.field_details, sel.item_allocations);

      if (Array.isArray(sel.sub_customers) && sel.sub_customers.length > 0) {
        const eligible = await getEligibleUnderDistributor(ledgerId, employeeId, isAdmin);
        const eligibleRetailerIds = new Set(eligible.retailers.map((r) => r.id));
        const eligibleFarmerIds = new Set(eligible.farmers.map((f) => f.id));

        for (const sub of sel.sub_customers) {
          const subId = Number(sub.party_id);
          if (sub.party_type === 'RETAILER') {
            if (!eligibleRetailerIds.has(subId)) throw new HttpError(400, `Retailer ${subId} is not mapped under this distributor`);
          } else if (sub.party_type === 'FARMER') {
            if (!eligibleFarmerIds.has(subId)) throw new HttpError(400, `Farmer ${subId} is not mapped under this distributor`);
          } else {
            throw new HttpError(400, "A distributor's sub-customer must be RETAILER or FARMER");
          }
          // addRow(sub.party_type, subId, false, toQty(sub.allocated_qty), primaryIndex);
          addRow(sub.party_type, subId, false, toQty(sub.allocated_qty), primaryIndex, sub.field_details, sub.item_allocations);
        }
      }

    } else if (sel.party_type === 'RETAILER') {
      const retailerId = Number(sel.party_id);
      if (!retailerId) throw new HttpError(400, 'party_id is required for a retailer selection');

      const eligible = await getEligibleUnderRetailer(retailerId, employeeId, isAdmin);
      // const primaryIndex = addRow('RETAILER', retailerId, true, toQty(sel.allocated_qty), null);
      const primaryIndex = addRow('RETAILER', retailerId, true, toQty(sel.allocated_qty), null, sel.field_details, sel.item_allocations);

      if (Array.isArray(sel.sub_customers) && sel.sub_customers.length > 0) {
        const eligibleFarmerIds = new Set((eligible.farmers || []).map((f) => f.id));
        for (const sub of sel.sub_customers) {
          if (sub.party_type !== 'FARMER') throw new HttpError(400, "A retailer's sub-customer must be FARMER");
          const subId = Number(sub.party_id);
          if (!eligibleFarmerIds.has(subId)) throw new HttpError(400, `Farmer ${subId} is not mapped under this retailer`);
          // addRow('FARMER', subId, false, toQty(sub.allocated_qty), primaryIndex);
          addRow('FARMER', subId, false, toQty(sub.allocated_qty), primaryIndex, sub.field_details, sub.item_allocations);
        }
      }

    } else { // FARMER — always a primary, never has sub_customers
      const farmerId = Number(sel.party_id);
      if (!farmerId) throw new HttpError(400, 'party_id is required for a farmer selection');
      await getEligibleForFarmer(farmerId, employeeId, isAdmin);
      // addRow('FARMER', farmerId, true, toQty(sel.allocated_qty), null);
      addRow('FARMER', farmerId, true, toQty(sel.allocated_qty), null, sel.field_details, sel.item_allocations);
    }
  }

  return rows;
}

// Part 7-8: sum <= requested qty; partial/zero allocation is valid.
function validateAllocationTotal(rows, productQty) {
  const total = rows.reduce((s, r) => s + (r.allocated_qty || 0), 0);
  if (total > productQty + 1e-9) {
    throw new HttpError(400, `Total allocated quantity (${total}) exceeds the requested quantity (${productQty})`);
  }
  return {
    requested_qty: productQty,
    allocated_qty: +total.toFixed(2),
    remaining_qty: +(productQty - total).toFixed(2),
  };
}

// Two-phase insert: primaries first (so we know their ids), then sub-rows
// with parent_customer_id resolved.
async function insertDemoCustomers(conn, demoId, rows, employeeId) {
  const insertedIds = new Array(rows.length).fill(null);
  const detailCols = DETAIL_COLS.join(', ');
  const detailMarks = DETAIL_COLS.map(() => '?').join(',');

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.parent_index !== null) continue;
    const [res] = await conn.query(
      `INSERT INTO demo_request_customers
        (demo_id, party_type, party_id, is_primary, parent_customer_id, allocated_qty, created_by, ${detailCols})
       VALUES (?,?,?,?,NULL,?,?,${detailMarks})`,
      [demoId, r.party_type, r.party_id, r.is_primary, r.allocated_qty, employeeId, ...detailValues(r)]
    );
    insertedIds[i] = res.insertId;
  }

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.parent_index === null) continue;
    const parentId = insertedIds[r.parent_index];
    const [res] = await conn.query(
      `INSERT INTO demo_request_customers
        (demo_id, party_type, party_id, is_primary, parent_customer_id, allocated_qty, created_by, ${detailCols})
       VALUES (?,?,?,?,?,?,?,${detailMarks})`,
      [demoId, r.party_type, r.party_id, r.is_primary, parentId, r.allocated_qty, employeeId, ...detailValues(r)]
    );
    insertedIds[i] = res.insertId;
  }
  return insertedIds;
}

// ============================================================
// ADMIN EDIT-MERGE (safe add/remove without destroying results)
// ============================================================

// All rows for a demo, active by default.
async function getDemoCustomers(demoId, { includeRemoved = false } = {}) {
  const [rows] = await db.query(
    `SELECT dc.*, c.name AS party_name, c.firm_name AS party_firm_name, c.contact_number AS party_contact
       FROM demo_request_customers dc
       JOIN customers c ON c.id = dc.party_id
      WHERE dc.demo_id = ? ${includeRemoved ? '' : 'AND dc.is_removed = 0'}
      ORDER BY dc.is_primary DESC, dc.parent_customer_id IS NULL DESC, dc.id ASC`,
    [demoId]
  );
  return rows;
}

// Merge newly-resolved selections into the demo's existing customer rows.
// Never deletes a row — only flips is_removed — so any demo_results tied to
// a row survive untouched.
// async function mergeDemoCustomers(conn, demoId, resolvedRows, employeeId) {
//   const [existing] = await conn.query(
//     'SELECT * FROM demo_request_customers WHERE demo_id = ? FOR UPDATE',
//     [demoId]
//   );
//   const byKey = new Map(existing.map((r) => [`${r.party_type}:${r.party_id}`, r]));
//   const keptKeys = new Set();
//   const insertedIds = new Array(resolvedRows.length).fill(null);

//   let added = 0, reactivated = 0, updated = 0;

//     const setDetails = DETAIL_COLS.map((c) => `${c} = ?`).join(', ');
//   const detailCols = DETAIL_COLS.join(', ');
//   const detailMarks = DETAIL_COLS.map(() => '?').join(',');

//   // pass 1: primaries
//   for (let i = 0; i < resolvedRows.length; i++) {
//     const r = resolvedRows[i];
//     if (r.parent_index !== null) continue;
//     const key = `${r.party_type}:${r.party_id}`;
//     keptKeys.add(key);
//     const existingRow = byKey.get(key);

//     if (existingRow) {
//       await conn.query(
//         `UPDATE demo_request_customers
//             SET is_primary = 1, parent_customer_id = NULL, allocated_qty = ?, is_removed = 0
//           WHERE id = ?`,
//         [r.allocated_qty, existingRow.id]
//       );
//       insertedIds[i] = existingRow.id;
//       if (existingRow.is_removed) reactivated++; else updated++;
//     } else {
//       const [res] = await conn.query(
//         `INSERT INTO demo_request_customers
//           (demo_id, party_type, party_id, is_primary, parent_customer_id, allocated_qty, created_by)
//          VALUES (?,?,?,1,NULL,?,?)`,
//         [demoId, r.party_type, r.party_id, r.allocated_qty, employeeId]
//       );
//       insertedIds[i] = res.insertId;
//       added++;
//     }
//   }

//   // pass 2: sub-customers
//   for (let i = 0; i < resolvedRows.length; i++) {
//     const r = resolvedRows[i];
//     if (r.parent_index === null) continue;
//     const key = `${r.party_type}:${r.party_id}`;
//     keptKeys.add(key);
//     const parentId = insertedIds[r.parent_index];
//     const existingRow = byKey.get(key);

//     if (existingRow) {
//       await conn.query(
//         `UPDATE demo_request_customers
//             SET is_primary = 0, parent_customer_id = ?, allocated_qty = ?, is_removed = 0
//           WHERE id = ?`,
//         [parentId, r.allocated_qty, existingRow.id]
//       );
//       insertedIds[i] = existingRow.id;
//       if (existingRow.is_removed) reactivated++; else updated++;
//     } else {
//       const [res] = await conn.query(
//         `INSERT INTO demo_request_customers
//           (demo_id, party_type, party_id, is_primary, parent_customer_id, allocated_qty, created_by)
//          VALUES (?,?,?,0,?,?,?)`,
//         [demoId, r.party_type, r.party_id, parentId, r.allocated_qty, employeeId]
//       );
//       insertedIds[i] = res.insertId;
//       added++;
//     }
//   }

//   // pass 3: soft-remove anything active that wasn't in the new set
//   let removed = 0;
//   for (const row of existing) {
//     const key = `${row.party_type}:${row.party_id}`;
//     if (!row.is_removed && !keptKeys.has(key)) {
//       await conn.query('UPDATE demo_request_customers SET is_removed = 1 WHERE id = ?', [row.id]);
//       removed++;
//     }
//   }

//   const [finalRows] = await conn.query(
//     'SELECT * FROM demo_request_customers WHERE demo_id = ? AND is_removed = 0',
//     [demoId]
//   );

//   return { added, reactivated, updated, removed, rows: finalRows };
// }

async function mergeDemoCustomers(conn, demoId, resolvedRows, employeeId) {
  const [existing] = await conn.query(
    'SELECT * FROM demo_request_customers WHERE demo_id = ? FOR UPDATE',
    [demoId]
  );
  const byKey = new Map(existing.map((r) => [`${r.party_type}:${r.party_id}`, r]));
  const keptKeys = new Set();
  const insertedIds = new Array(resolvedRows.length).fill(null);

  let added = 0, reactivated = 0, updated = 0;

  const setDetails = DETAIL_COLS.map((c) => `${c} = ?`).join(', ');
  const detailCols = DETAIL_COLS.join(', ');
  const detailMarks = DETAIL_COLS.map(() => '?').join(',');

  // pass 1: primaries
  for (let i = 0; i < resolvedRows.length; i++) {
    const r = resolvedRows[i];
    if (r.parent_index !== null) continue;
    const key = `${r.party_type}:${r.party_id}`;
    keptKeys.add(key);
    const existingRow = byKey.get(key);

    if (existingRow) {
      await conn.query(
        `UPDATE demo_request_customers
            SET is_primary = 1, parent_customer_id = NULL, allocated_qty = ?, is_removed = 0, ${setDetails}
          WHERE id = ?`,
        [r.allocated_qty, ...detailValues(r), existingRow.id]
      );
      insertedIds[i] = existingRow.id;
      if (existingRow.is_removed) reactivated++; else updated++;
    } else {
      const [res] = await conn.query(
        `INSERT INTO demo_request_customers
          (demo_id, party_type, party_id, is_primary, parent_customer_id, allocated_qty, created_by, ${detailCols})
         VALUES (?,?,?,1,NULL,?,?,${detailMarks})`,
        [demoId, r.party_type, r.party_id, r.allocated_qty, employeeId, ...detailValues(r)]
      );
      insertedIds[i] = res.insertId;
      added++;
    }
  }

  // pass 2: sub-customers
  for (let i = 0; i < resolvedRows.length; i++) {
    const r = resolvedRows[i];
    if (r.parent_index === null) continue;
    const key = `${r.party_type}:${r.party_id}`;
    keptKeys.add(key);
    const parentId = insertedIds[r.parent_index];
    const existingRow = byKey.get(key);

    if (existingRow) {
      await conn.query(
        `UPDATE demo_request_customers
            SET is_primary = 0, parent_customer_id = ?, allocated_qty = ?, is_removed = 0, ${setDetails}
          WHERE id = ?`,
        [parentId, r.allocated_qty, ...detailValues(r), existingRow.id]
      );
      insertedIds[i] = existingRow.id;
      if (existingRow.is_removed) reactivated++; else updated++;
    } else {
      const [res] = await conn.query(
        `INSERT INTO demo_request_customers
          (demo_id, party_type, party_id, is_primary, parent_customer_id, allocated_qty, created_by, ${detailCols})
         VALUES (?,?,?,0,?,?,?,${detailMarks})`,
        [demoId, r.party_type, r.party_id, parentId, r.allocated_qty, employeeId, ...detailValues(r)]
      );
      insertedIds[i] = res.insertId;
      added++;
    }
  }

  // pass 3: soft-remove anything active that wasn't in the new set
  let removed = 0;
  for (const row of existing) {
    const key = `${row.party_type}:${row.party_id}`;
    if (!row.is_removed && !keptKeys.has(key)) {
      await conn.query('UPDATE demo_request_customers SET is_removed = 1 WHERE id = ?', [row.id]);
      removed++;
    }
  }

  const [finalRows] = await conn.query(
    'SELECT * FROM demo_request_customers WHERE demo_id = ? AND is_removed = 0',
    [demoId]
  );

  // CHANGED (Package G): ids[i] = the customer row id of resolvedRows[i]
  return { added, reactivated, updated, removed, rows: finalRows, ids: insertedIds };
}

// Quantity edits for customers already on the demo. Runs inside the caller's transaction.
// CHANGED (Package G): allocations: [{ id, items?: [{ demo_item_id, allocated_qty }],
//   allocated_qty? (older screens: the FIRST product's quantity), field_details? }].
// Every product is checked: its customers' total must not exceed its requested quantity.
// (productQty is no longer used; kept so older callers still work.)
// eslint-disable-next-line no-unused-vars
async function applyAllocationEdits(conn, demoId, allocations, productQty) {
  if (!Array.isArray(allocations)) throw new HttpError(400, 'allocations must be an array');

  const [rows] = await conn.query(
    'SELECT id FROM demo_request_customers WHERE demo_id = ? AND is_removed = 0 FOR UPDATE',
    [demoId]
  );
  const active = new Set(rows.map((r) => Number(r.id)));
  const items = await getItemRows(conn, demoId);
  await ensureAllocRows(conn, demoId);
  const existing = (await getAllocRows(conn, demoId)).filter((r) => !r.virtual); // stored rows only
  let changed = 0;
  const touched = [];
  const detailEdits = [];

  for (const a of allocations) {
    const cid = Number(a.id);
    if (!active.has(cid)) throw new HttpError(400, `Customer row ${a.id} is not part of this demo`);
    let qtyByItem = null;
    if (a.items !== undefined) {
      const list = parseItemAllocs(a.items);
      qtyByItem = resolveItemAllocs(items, list || []);
    } else if (a.allocated_qty !== undefined && items.length) {
      qtyByItem = new Map([[Number(items[0].id), toQty(a.allocated_qty)]]);
    }
    if (qtyByItem) {
      changed += await writeCustomerItems(conn, demoId, cid, qtyByItem, existing, null);
      touched.push(cid);
    }
    if (a.field_details !== undefined) detailEdits.push([cid, parseFieldDetails(a.field_details)]);
  }
  if (touched.length) await refreshCustomerTotals(conn, demoId, touched);

  const setDetails = DETAIL_COLS.map((c) => `${c} = ?`).join(', ');
  for (const [cid, det] of detailEdits) {
    await conn.query(
      `UPDATE demo_request_customers SET ${setDetails} WHERE id = ? AND demo_id = ?`,
      [...DETAIL_COLS.map((c) => det[c]), cid, demoId]
    );
  }

  const summary = await allocationSummary(conn, demoId, { throwOnExcess: true });
  return { ...summary, changed_count: changed + detailEdits.length };
}
// total rows (read or unread) – used for pagination in the web bell
async function notificationTotal(userId, { unreadOnly = false, types = [], pendingOnly = false } = {}) {
  const where = ['n.user_id = ?'];
  const vals = [userId];
  if (unreadOnly) where.push('n.is_read = 0');
  if (types.length) { where.push('n.type IN (?)'); vals.push(types); }
  if (pendingOnly) where.push("d.status = 'PENDING_APPROVAL'");

  const [[row]] = await db.query(
    `SELECT COUNT(*) AS cnt
       FROM demo_notifications n
       LEFT JOIN demo_requests d ON d.id = n.demo_id
      WHERE ${where.join(' AND ')}`,
    vals
  );
  return row.cnt;
}

async function deleteNotification(userId, notificationId) {
  const [r] = await db.query(
    'DELETE FROM demo_notifications WHERE id = ? AND user_id = ?',
    [notificationId, userId]
  );
  return r.affectedRows;
}

// types are mandatory so this can never wipe every notification of a user
async function deleteAllNotifications(userId, { types = [] } = {}) {
  if (!types.length) return 0;
  const [r] = await db.query(
    'DELETE FROM demo_notifications WHERE user_id = ? AND type IN (?)',
    [userId, types]
  );
  return r.affectedRows;
}
module.exports = {
  db, HttpError, MAX_RESULTS, MAX_RESULT_PHOTOS, RESULT_ELIGIBLE_STATUSES, PARTY_TABLE, PARTY_NAME_COL,
  getApproverIds, canApprove, canApproveDemo, hasDirectReports, getManagerIds, notifyUsers,
  listNotifications, unreadCount, markRead, markAllRead,
  insertDemo, updateFields, replaceItems, saveProofs, uploadProofs, uploadResultPhotos, log, getDemoFull,
  getFieldOfficers, getPartyDropdown,
  getMyApprovedDemos, getResultsForDemo, listAllResults,
  pendingApprovalCount, clearSubmittedNotifications,
  replaceSingleItem, getSingleItemQty,
  signPathSafe: signPath,

  // NEW (Package G): several products per demo, customer quantity per product
  requireActiveCrop, setDemoCropOnEdit,
  calcProducts, syncProducts, getItemRows, parseItemAllocs, saveRowAllocations, ensureAllocRows,
  allocationSummary, attachItemAllocations, getAllocRows, refreshCustomerTotals,

  // customer-mapping bridge
  getEligibleUnderDistributor,
  getEligibleUnderRetailer,
  getEligibleForFarmer,
  resolveSelections,
  validateAllocationTotal,
  insertDemoCustomers,
  getDemoCustomers,
  mergeDemoCustomers, applyAllocationEdits, parseTypes,  notificationTotal, deleteNotification, deleteAllNotifications, syncHeaderFromFirstCustomer
};