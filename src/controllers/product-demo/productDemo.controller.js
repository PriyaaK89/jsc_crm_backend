// controllers/demoController.js
// STEP 3: business logic for the Product Demo module

const m = require('../../models/product-demo/productDemo.model');
const demoStock = require('../../services/product-demo/demoStock'); // NEW (stock-ledger)
const stockQuery = require('../../services/stock/stockQuery'); // NEW (stock-ledger)
const progress = require('../../models/product-demo/demoProgress.model'); // NEW (22 Dec 2026): product-wise results

const { db, HttpError, MAX_RESULTS, MAX_RESULT_PHOTOS, RESULT_ELIGIBLE_STATUSES, PARTY_TABLE, PARTY_NAME_COL } = m;

const DEMO_TYPES = ['FARMER_FIELD', 'RETAILER_COUNTER', 'DISTRIBUTOR_TRIAL', 'COMPETITOR_COMPARISON'];
const SOIL_TYPES = ['LOAMY', 'SANDY', 'CLAY', 'BLACK_COTTON'];
const IRRIGATION = ['IRRIGATED', 'RAINFED'];
const OUTCOMES = ['POSITIVE', 'NEUTRAL', 'NEGATIVE'];

// multipart/form-data sends arrays as JSON strings
const parseItems = (raw) => {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch { throw new HttpError(400, 'items must be valid JSON'); }
};

// NEW (Package G): products: [...] (several products of one crop). The older single
// `product` is still accepted and means a one-product list.
const parseJsonField = (raw, name) => {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch { throw new HttpError(400, `${name} must be valid JSON`); }
};
const parseProducts = (body) => {
  const list = parseJsonField(body.products, 'products');
  if (list !== undefined && list !== null && list !== '') {
    if (!Array.isArray(list)) throw new HttpError(400, 'products must be a list');
    return { products: list, legacy: false };
  }
  const one = parseJsonField(body.product, 'product');
  if (one !== undefined && one !== null && one !== '') return { products: [one], legacy: true };
  return { products: undefined, legacy: false };
};

function validateBody(b, { partial = false } = {}) {
  if (!partial && (!b.party_id || !b.demo_type)) {
    throw new HttpError(400, 'party_id and demo_type are required');
  }
  if (b.demo_type !== undefined && !DEMO_TYPES.includes(b.demo_type)) {
    throw new HttpError(400, `demo_type must be one of ${DEMO_TYPES.join(', ')}`);
  }
  if (b.soil_type && !SOIL_TYPES.includes(b.soil_type)) throw new HttpError(400, 'Invalid soil_type');
  if (b.irrigation_type && !IRRIGATION.includes(b.irrigation_type)) {
    throw new HttpError(400, 'Invalid irrigation_type');
  }

  // On create: required when the switch is on. On edit: only check what was sent.
  const sponsorOn = ['true', '1', 1, true].includes(b.is_distributor_sponsored);
  if (sponsorOn && !partial && !b.distributor_ledger_id) {
    if (!(b.distributor_name || '').trim()) throw new HttpError(400, 'Distributor / Firm name is required');
    if (!(b.distributor_contact || '').trim()) throw new HttpError(400, 'Contact person is required');
  }
  if (b.sponsorship_share_pct !== undefined && b.sponsorship_share_pct !== null && b.sponsorship_share_pct !== '') {
    const n = Number(b.sponsorship_share_pct);
    if (!Number.isFinite(n) || n < 0 || n > 100) {
      throw new HttpError(400, 'Sponsorship share % must be between 0 and 100');
    }
  }

}

function optionalDate(v) {
  if (v === undefined || v === null || v === '') return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) {
    throw new HttpError(400, 'result_date must be in YYYY-MM-DD format');
  }
  return v;
}

function optionalNumber(v, name, { min, max } = {}) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || (min !== undefined && n < min) || (max !== undefined && n > max)) {
    throw new HttpError(400, `Invalid ${name}`);
  }
  return n;
}

// One place to turn errors into responses and roll back
async function run(res, conn, fn) {
  try {
    await fn();
  } catch (err) {
    if (conn) { try { await conn.rollback(); } catch (_) { /* ignore */ } }
    if (err instanceof HttpError) return res.status(err.status).json({ success: false, message: err.message });
    // NEW (stock-ledger): demo stock would go negative -> the approver confirms (nothing saved)
    if (err && err.code === 'NEGATIVE_STOCK_CONFIRM') {
      return res.status(409).json({
        success: false, message: err.message, error_type: 'NEGATIVE_STOCK_CONFIRM', stock_warnings: err.stockWarnings || [],
      });
    }
    console.error('[demo]', err);
    return res.status(500).json({ success: false, message: 'Something went wrong' });
  } finally {
    if (conn) conn.release();
  }
}

// ------------------------------------------------------------------ CREATE
// Employee raises a demo request from the Flutter app.
exports.createDemo = async (req, res) => {
  const conn = await db.getConnection();
  await run(res, conn, async () => {
    const b = { ...req.body };
    b.product = typeof req.body.product === 'string' ? JSON.parse(req.body.product) : req.body.product;
    b.products = parseProducts(req.body).products; // NEW (Package G)
    b.selections = typeof req.body.selections === 'string' ? JSON.parse(req.body.selections) : req.body.selections;
    if (!b.products) throw new HttpError(400, 'A product is required');
    // CHANGED (22 Dec 2026, product-wise results): there is no separate Demo Crop; each product
    // uses its own crop for its results. A demo_crop_id sent by the 21 Dec app is ignored.
    delete b.demo_crop_id;

        let allocationsEdit = req.body.allocations;
    if (typeof allocationsEdit === 'string') {
      try { allocationsEdit = JSON.parse(allocationsEdit); }
      catch { throw new HttpError(400, 'allocations must be valid JSON'); }
    }

    if (!b.demo_type || !DEMO_TYPES.includes(b.demo_type)) {
      throw new HttpError(400, `demo_type must be one of ${DEMO_TYPES.join(', ')}`);
    }
    if (b.soil_type && !SOIL_TYPES.includes(b.soil_type)) throw new HttpError(400, 'Invalid soil_type');
    if (b.irrigation_type && !IRRIGATION.includes(b.irrigation_type)) throw new HttpError(400, 'Invalid irrigation_type');

    const sponsorOn = ['true', '1', 1, true].includes(b.is_distributor_sponsored);
    if (sponsorOn && !b.distributor_ledger_id) {
      if (!(b.distributor_name || '').trim()) throw new HttpError(400, 'Distributor / Firm name is required');
      if (!(b.distributor_contact || '').trim()) throw new HttpError(400, 'Contact person is required');
    }
    if (b.sponsorship_share_pct !== undefined && b.sponsorship_share_pct !== null && b.sponsorship_share_pct !== '') {
      const n = Number(b.sponsorship_share_pct);
      if (!Number.isFinite(n) || n < 0 || n > 100) throw new HttpError(400, 'Sponsorship share % must be between 0 and 100');
    }

    const isAdminRole = ['ADMIN', 'SUPER_ADMIN'].includes(req.user.role);
    const [[me]] = await conn.query('SELECT reporting_under FROM users WHERE id = ?', [req.user.id]);
    b.field_officer_id = (me && me.reporting_under) || null;
    if (typeof b.distributor_name === 'string') b.distributor_name = b.distributor_name.trim();
    if (typeof b.distributor_contact === 'string') b.distributor_contact = b.distributor_contact.trim();

    const uploaded = await m.uploadProofs(req.files); // MinIO first, then DB

    await conn.beginTransaction();

    const { demoId, demoNo, total, items: demoItems } = await m.insertDemo(conn, b, req.user.id);

    const rows = await m.resolveSelections(b.selections, req.user.id, isAdminRole);
    const customerIds = await m.insertDemoCustomers(conn, demoId, rows, req.user.id);
    // CHANGED (Package G): quantity per customer per product; each product's total is checked
    await m.saveRowAllocations(conn, demoId, rows, customerIds, req.user.id);
    const allocation = await m.allocationSummary(conn, demoId);

      const firstPrimary = rows.find((r) => r.parent_index === null);
    await m.syncHeaderFromFirstCustomer(conn, demoId, firstPrimary && firstPrimary.details);

    await m.saveProofs(conn, demoId, uploaded, req.user.id);
    await m.log(
      conn, demoId, req.user.id, 'CREATED',
      `Customers: ${rows.length}, allocated ${allocation.allocated_qty}/${allocation.requested_qty}` +
        (demoItems.length > 1 ? `, products: ${demoItems.length}` : '')
    );

        const notifyIds = await m.getApproverIds(conn, req.user.id);

    //     const approverIds = await m.getApproverIds(conn, req.user.id);
    // const managerIds = await m.getManagerIds(conn, [req.user.id]);
    // const notifyIds = [...new Set([...approverIds, ...managerIds])].filter((id) => id !== req.user.id);

    await conn.commit();

    m.notifyUsers(notifyIds, {
      demoId,
      type: 'DEMO_SUBMITTED',
      title: 'New demo request',
      message: `${demoNo} (₹${total}) is waiting for your approval`,
    }).catch((e) => console.error('[demo notify]', e));

    res.status(201).json({
      success: true,
      message: 'Demo request submitted',
      data: { id: demoId, demo_no: demoNo, allocation },
    });
  });
};

// -------------------------------------------------------------------- LIST
// Approvers see everything; others see demos they created or are assigned to.
exports.listDemos = async (req, res) => {
  await run(res, null, async () => {
    const { status, party_id, crop_id, search, page = 1, limit = 20 } = req.query;
    // NEW — ?mine=1 : only the logged-in employee's own demos (APK My Order History),
    // even for approvers / managers who otherwise also see others' demos
    const mineOnly = ['1', 'true', 'yes'].includes(String(req.query.mine || '').toLowerCase());

    const approver = await m.canApprove(db, req.user);
    const isManager = await m.hasDirectReports(db, req.user.id);

    const where = [];
    const vals = [];
    if (mineOnly) {
      where.push('(d.created_by = ? OR d.field_officer_id = ?)');
      vals.push(req.user.id, req.user.id);
    } else if (!approver) {
      where.push(`(d.created_by = ? OR d.field_officer_id = ?
        OR d.created_by IN (SELECT id FROM users WHERE reporting_under = ?)
        OR d.field_officer_id IN (SELECT id FROM users WHERE reporting_under = ?))`);
      vals.push(req.user.id, req.user.id, req.user.id, req.user.id);
    }
    // if (status) { where.push('d.status = ?'); vals.push(status); }
       if (status) {
      const list = String(status).split(',').map((s) => s.trim()).filter(Boolean);
      if (list.length) { where.push('d.status IN (?)'); vals.push(list); }
    }
    // CHANGED (22 Dec 2026): a demo matches when any of its products uses the crop for its results
    if (crop_id) {
      where.push('(d.crop_id = ? OR EXISTS (SELECT 1 FROM demo_request_items ci WHERE ci.demo_id = d.id AND ci.result_crop_id = ?))');
      vals.push(crop_id, crop_id);
    }
    if (party_id) {
      where.push(`(d.party_id = ? OR EXISTS (
        SELECT 1 FROM demo_request_customers dc
         WHERE dc.demo_id = d.id AND dc.is_removed = 0 AND dc.party_id = ?))`);
      vals.push(party_id, party_id);
    }
    if (search && String(search).trim()) {
      const like = `%${String(search).trim()}%`;
      where.push(`(d.demo_no LIKE ? OR EXISTS (
        SELECT 1 FROM demo_request_customers dc
          JOIN ${PARTY_TABLE} c ON c.id = dc.party_id
         WHERE dc.demo_id = d.id AND dc.is_removed = 0 AND c.${PARTY_NAME_COL} LIKE ?))`);
      vals.push(like, like);
    }

    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const lim = Math.min(Number(limit) || 20, 100);
    const pg = Math.max(Number(page) || 1, 1);
    const off = (pg - 1) * lim;

    const [rows] = await db.query(
      `SELECT d.id, d.demo_no, d.party_id, d.demo_type, d.total_value, d.status, d.results_count,
              d.created_by, cu.name AS created_by_name,
              d.followup_reminder_date, d.created_at,
              d.crop_id, cr.crop_name,
              COALESCE(p.${PARTY_NAME_COL},
                (SELECT c.${PARTY_NAME_COL}
                   FROM demo_request_customers dc
                   JOIN ${PARTY_TABLE} c ON c.id = dc.party_id
                  WHERE dc.demo_id = d.id AND dc.is_removed = 0
                  ORDER BY dc.is_primary DESC, dc.id ASC LIMIT 1)) AS party_name,
              (SELECT COUNT(*) FROM demo_request_customers dc
                WHERE dc.demo_id = d.id AND dc.is_removed = 0) AS customer_count,
              (SELECT COUNT(*) FROM demo_request_customers dc
                WHERE dc.demo_id = d.id AND dc.is_removed = 0
                  AND dc.result_status = 'COMPLETED') AS completed_customer_count,
              (SELECT i.item_name FROM demo_request_items i
                WHERE i.demo_id = d.id ORDER BY i.id LIMIT 1) AS product_name
         FROM demo_requests d
         LEFT JOIN ${PARTY_TABLE} p ON p.id = d.party_id
         LEFT JOIN users cu ON cu.id = d.created_by
         LEFT JOIN crops cr ON cr.id = d.crop_id
         ${w}
        ORDER BY d.id DESC
        LIMIT ? OFFSET ?`,
      [...vals, lim, off]
    );

    const [[{ total }]] = await db.query(
      `SELECT COUNT(*) AS total FROM demo_requests d ${w}`,
      vals
    );

    // NEW (Package G): demos with several products show every product name
    if (rows.length) {
      const [its] = await db.query(
        `SELECT i.demo_id, i.item_name, c.crop_name AS result_crop_name
           FROM demo_request_items i LEFT JOIN crops c ON c.id = i.result_crop_id
          WHERE i.demo_id IN (?) ORDER BY i.demo_id, i.id`,
        [rows.map((r) => r.id)]
      );
      const names = new Map();
      const crops = new Map(); // NEW (22 Dec 2026): every product's result crop
      for (const it of its) {
        if (!names.has(it.demo_id)) { names.set(it.demo_id, []); crops.set(it.demo_id, []); }
        if (it.item_name) names.get(it.demo_id).push(it.item_name);
        if (it.result_crop_name && !crops.get(it.demo_id).includes(it.result_crop_name)) crops.get(it.demo_id).push(it.result_crop_name);
      }
      for (const r of rows) {
        const list = names.get(r.id) || [];
        r.product_count = list.length;
        if (list.length > 1) r.product_name = list.join(', ');
        const cl = crops.get(r.id) || [];
        if (cl.length > 1 || (cl.length === 1 && !r.crop_name)) r.crop_name = cl.join(', ');
      }
    }

    res.json({ success: true, data: rows, total, page: pg, limit: lim, can_approve: approver || isManager });
  });
};

exports.getDemo = async (req, res) => {
  await run(res, null, async () => {
    const demo = await m.getDemoFull(db, req.params.id);
    if (!demo) throw new HttpError(404, 'Demo request not found');
    const approver = await m.canApproveDemo(db, req.user, demo);
    const involved = demo.created_by === req.user.id || demo.field_officer_id === req.user.id;
    if (!approver && !involved) throw new HttpError(403, 'Not allowed to view this demo');

        const pendingCustomers = (demo.customers || []).filter((c) => c.result_status !== 'COMPLETED').length;
    const canAddResult =
      (approver || involved) &&
      RESULT_ELIGIBLE_STATUSES.includes(demo.status) &&
      pendingCustomers > 0;

    // NEW (stock-ledger): stock issued for the demo and its adjustment history
    const stockIssue = await demoStock.summary(db, demo);

    res.json({
      success: true,
      data: {
        ...demo,
        can_add_result: canAddResult,
        pending_customer_count: pendingCustomers,
        next_result_no: demo.results_count + 1,
        max_result_photos: MAX_RESULT_PHOTOS,
        stock_issue: stockIssue,
      },
      can_approve: approver,
    });
  });
};

// ------------------------------------------------------------------- EDIT
// Approvers can edit until the demo is REJECTED/COMPLETED.
// The creator can edit only while it is still PENDING_APPROVAL.
exports.updateDemo = async (req, res) => {
  const conn = await db.getConnection();
  await run(res, conn, async () => {
    const b = { ...req.body };
    b.product = req.body.product !== undefined
      ? (typeof req.body.product === 'string' ? JSON.parse(req.body.product) : req.body.product)
      : undefined;
    b.selections = req.body.selections !== undefined
      ? (typeof req.body.selections === 'string' ? JSON.parse(req.body.selections) : req.body.selections)
      : undefined;

       let allocationsEdit = req.body.allocations;
    if (typeof allocationsEdit === 'string') {
      try { allocationsEdit = JSON.parse(allocationsEdit); }
      catch { throw new HttpError(400, 'allocations must be valid JSON'); }
    }

    validateBody(b, { partial: true });
    if (typeof b.distributor_name === 'string') b.distributor_name = b.distributor_name.trim();
    if (typeof b.distributor_contact === 'string') b.distributor_contact = b.distributor_contact.trim();

    const isAdminRole = ['ADMIN', 'SUPER_ADMIN'].includes(req.user.role);

    await conn.beginTransaction();
    const [[demo]] = await conn.query('SELECT * FROM demo_requests WHERE id = ? FOR UPDATE', [req.params.id]);
    if (!demo) throw new HttpError(404, 'Demo request not found');

    const approver = await m.canApproveDemo(conn, req.user, demo);
    const ownerEdit = demo.created_by === req.user.id && demo.status === 'PENDING_APPROVAL';
    const approverEdit = approver && !['REJECTED', 'COMPLETED'].includes(demo.status);
    if (!ownerEdit && !approverEdit) throw new HttpError(403, 'You cannot edit this demo in its current status');

    const changes = [];

    // NEW (stock-ledger): once stock is issued, the product cannot change and every change
    // of the allocated total posts only the difference (see services/product-demo/demoStock.js)
    // CHANGED (Package G): the same, per product row
    const stockIssued = !!demo.stock_issued_at;
    await m.ensureAllocRows(conn, demo.id); // customers saved by the older code get their product row
    const itemsBefore = await demoStock.itemsOf(conn, demo.id);
    const allocBefore = stockIssued ? await demoStock.allocatedByItem(conn, demo.id) : new Map();

    // products sent: `products` (list) or the older single `product` (= the first product)
    const { products: sentProducts, legacy: legacyProduct } = parseProducts(req.body);
    let products = sentProducts;
    if (products && legacyProduct && itemsBefore.length > 1) {
      // an older screen edits only the first product; the other products stay as they are
      products = [
        { ...products[0], demo_item_id: itemsBefore[0].demo_item_id },
        ...itemsBefore.slice(1).map((i) => ({
          demo_item_id: i.demo_item_id, stock_item_id: i.stock_item_id, item_name: i.item_name,
          qty: i.qty, unit: i.unit, rate: i.rate, is_free_sample: i.is_free_sample === undefined ? 1 : i.is_free_sample,
        })),
      ];
    }
    if (products && legacyProduct && itemsBefore.length === 1 && !products[0].demo_item_id) {
      products = [{ ...products[0], demo_item_id: itemsBefore[0].demo_item_id }];
    }
    if (stockIssued && products) {
      for (const p of products) {
        const row = itemsBefore.find((i) => Number(i.demo_item_id) === Number(p.demo_item_id))
          || itemsBefore.find((i) => Number(i.stock_item_id) === Number(p.stock_item_id));
        if (!row) throw new HttpError(400, 'Stock was already issued for this demo, so products cannot be added, removed or changed');
        if (Number(p.stock_item_id) !== Number(row.stock_item_id)) {
          throw new HttpError(400, 'Stock was already issued for this demo, so the product cannot be changed');
        }
        if (!demoStock.isBaseUnit(row) && Number(p.qty) !== Number(row.qty)) {
          throw new HttpError(400, `This demo's quantity was entered in ${row.unit || 'another unit'}. Use "Adjust issued stock" to change the quantity issued in ${row.base_unit || 'the base unit'}.`);
        }
      }
    }

    // CHANGED (22 Dec 2026, product-wise results): no separate Demo Crop. crop_id is not an
    // ordinary field: it follows the first product's crop; each product's crop is changed only
    // through PATCH /:id/crop (with demo_item_id) under the result rules.
    delete b.crop_id;
    delete b.demo_crop_id;

    // ---- products (edited in place, so customer quantities and issued stock stay linked) ----
    let productQty = itemsBefore.length ? Number(itemsBefore[0].qty) : 0;
    if (products !== undefined) {
      const r = await m.syncProducts(conn, demo.id, products, { stockIssued });
      productQty = r.items.length ? Number(r.items[0].qty) : 0;
      changes.push(...r.changes);
    }

    // ---- customer selections (add/remove is always soft) ----
    // let allocation = null;
    // if (b.selections !== undefined) {
    //   const rows = await m.resolveSelections(b.selections, req.user.id, isAdminRole);
    //   const mergeResult = await m.mergeDemoCustomers(conn, demo.id, rows, req.user.id);
    //   allocation = m.validateAllocationTotal(mergeResult.rows, productQty);
    //   changes.push(`customers: +${mergeResult.added} reactivated:${mergeResult.reactivated} updated:${mergeResult.updated} removed:${mergeResult.removed}`);
    // } else if (b.product !== undefined) {
    //   // product qty changed but selections didn't — still re-validate the total
    //   const activeRows = await m.getDemoCustomers(demo.id);
    //   allocation = m.validateAllocationTotal(activeRows, productQty);
    // }

        // ---- customer selections (add/remove is always soft) ----
    // CHANGED (Package G): quantities are saved per customer per product, and every product's
    // customers together may not exceed that product's requested quantity
    let allocation = null;
    if (b.selections !== undefined) {
      const rows = await m.resolveSelections(b.selections, req.user.id, isAdminRole);
      const mergeResult = await m.mergeDemoCustomers(conn, demo.id, rows, req.user.id);
      await m.saveRowAllocations(conn, demo.id, rows, mergeResult.ids, req.user.id);
      allocation = await m.allocationSummary(conn, demo.id);
      changes.push(`customers: +${mergeResult.added} reactivated:${mergeResult.reactivated} updated:${mergeResult.updated} removed:${mergeResult.removed}`);
    } else if (allocationsEdit !== undefined) {
      // admin edits quantities of the existing customers
      allocation = await m.applyAllocationEdits(conn, demo.id, allocationsEdit, productQty);
      if (allocation.changed_count) changes.push(`customer quantities edited (${allocation.changed_count})`);
    } else if (products !== undefined) {
      // product qty changed but selections didn't — still re-validate every product's total
      allocation = await m.allocationSummary(conn, demo.id);
    }

    // NEW (stock-ledger): allocated total changed after stock issue -> post the difference
    // CHANGED (Package G): per product, from that product's godown and batch
    let stockAdjustment = null;
    if (stockIssued) {
      stockAdjustment = await demoStock.followAllocations(conn, demo, allocBefore, {
        reason: (b.edit_remarks && String(b.edit_remarks).trim()) || null,
        userId: req.user.id,
        confirmNegative: stockQuery.isConfirmed(req.body.confirm_negative_stock),
      });
      if (stockAdjustment) {
        for (const it of stockAdjustment.items) {
          changes.push(`stock issued ${it.item_name ? `${it.item_name} ` : ''}${it.before} -> ${it.after} ${it.unit || ''}`.trim());
        }
      }
    }

    // NEW (22 Dec 2026): products / quantities changed -> each customer's progress per product
    // again (a customer who now has another product to report is no longer COMPLETED). The demo
    // status itself is not changed here.
    if (RESULT_ELIGIBLE_STATUSES.includes(demo.status)
        && (products !== undefined || b.selections !== undefined || allocationsEdit !== undefined)) {
      await progress.refreshAllCustomers(conn, demo.id);
    }

    // ---- ordinary fields ----
    await m.updateFields(conn, demo.id, b);

    const uploaded = await m.uploadProofs(req.files);
    await m.saveProofs(conn, demo.id, uploaded, req.user.id);

    const actorIsAdmin = demo.created_by !== req.user.id;
    await m.log(
      conn, demo.id, req.user.id, actorIsAdmin ? 'EDITED_BY_ADMIN' : 'EDITED',
      [b.edit_remarks, ...changes].filter(Boolean).join(' | ') || null
    );
    await conn.commit();

    if (actorIsAdmin) {
      m.notifyUsers([demo.created_by, demo.field_officer_id].filter((id) => id !== req.user.id), {
        demoId: demo.id,
        type: 'DEMO_EDITED',
        title: 'Demo request edited',
        message: `${demo.demo_no} was updated by an approver`,
      }).catch((e) => console.error('[demo notify]', e));
    }

    res.json({ success: true, message: 'Demo request updated', allocation, stock_adjustment: stockAdjustment });
  });
};

// ---------------------------------------------------------- APPROVE/REJECT
async function decide(req, res, action) {
  const conn = await db.getConnection();
  await run(res, conn, async () => {
    const remarks = ((req.body && req.body.remarks) || '').trim();

    if (action === 'REJECTED' && !remarks) throw new HttpError(400, 'Rejection reason is required');

    await conn.beginTransaction();
    const [[demo]] = await conn.query('SELECT * FROM demo_requests WHERE id = ? FOR UPDATE', [req.params.id]);
    if (!demo) throw new HttpError(404, 'Demo request not found');
    if (!(await m.canApproveDemo(conn, req.user, demo))) throw new HttpError(403, 'You do not have approval access');
    if (demo.status !== 'PENDING_APPROVAL') throw new HttpError(400, `Demo is already ${demo.status}`);

    let stockIssue = null;
    if (action === 'APPROVED') {
      // NEW (stock-ledger): stock goes out only now, from the godown / batch the approver chose
      // CHANGED (Package G): per product; customers saved by the older code get their product row
      await m.ensureAllocRows(conn, demo.id);
      stockIssue = await demoStock.issueOnApproval(conn, demo, req.body || {}, req.user.id);
      await conn.query(
        "UPDATE demo_requests SET status = 'APPROVED', approved_by = ?, approved_at = NOW(), rejection_reason = NULL WHERE id = ?",
        [req.user.id, demo.id]
      );
    } else {
      await conn.query(
        "UPDATE demo_requests SET status = 'REJECTED', approved_by = ?, approved_at = NOW(), rejection_reason = ? WHERE id = ?",
        [req.user.id, remarks, demo.id]
      );
    }
    // CHANGED (Package G): one line per product (godown, batch or "no batch")
    const stockNote = stockIssue
      ? (stockIssue.items && stockIssue.items.length > 1
        ? `Stock issued: ${stockIssue.items.map((it) => `${it.item_name || 'item'} ${it.issued_qty} ${it.unit || ''} from ${it.godown_name}${it.batch_no ? `, batch ${it.batch_no}` : ', no batch'}`.replace(/\s+/g, ' ')).join('; ')}`
        : `Stock issued: ${stockIssue.issued_qty} ${stockIssue.unit || ''} from ${stockIssue.godown_name}${stockIssue.batch_no ? `, batch ${stockIssue.batch_no}` : ''}`)
      : null;
    await m.log(conn, demo.id, req.user.id, action, [remarks, stockNote].filter(Boolean).join(' | ') || null);
    await conn.commit();
    m.clearSubmittedNotifications(demo.id).catch((e) => console.error('[demo notify clear]', e));

    m.notifyUsers([demo.created_by, demo.field_officer_id].filter((id) => id !== req.user.id), {
      demoId: demo.id,
      type: action === 'APPROVED' ? 'DEMO_APPROVED' : 'DEMO_REJECTED',
      title: action === 'APPROVED' ? 'Demo request approved' : 'Demo request rejected',
      message: action === 'APPROVED'
        ? `${demo.demo_no} is approved. You can now issue stock and add results.`
        : `${demo.demo_no} was rejected: ${remarks}`,
    }).catch((e) => console.error('[demo notify]', e));

    res.json({ success: true, message: `Demo ${action.toLowerCase()}`, ...(stockIssue ? { stock_issue: stockIssue } : {}) });
  });
}
exports.approveDemo = (req, res) => decide(req, res, 'APPROVED');
exports.rejectDemo = (req, res) => decide(req, res, 'REJECTED');

// NEW (stock-ledger) — controlled correction of the quantity issued for an OLDER demo whose
// quantity was entered in a unit other than the base unit. Body:
//   { issued_qty (base unit), reason, confirm_negative_stock }
// Only the difference is posted; previous / revised quantity, user and date are recorded.
exports.adjustDemoStock = async (req, res) => {
  const conn = await db.getConnection();
  await run(res, conn, async () => {
    const reason = String((req.body && req.body.reason) || '').trim();
    if (reason.length < 3) throw new HttpError(400, 'Please enter the reason for the adjustment');
    const raw = req.body ? req.body.issued_qty : undefined;
    const qty = Number(raw);
    if (raw === undefined || raw === null || raw === '' || !Number.isFinite(qty) || qty < 0) {
      throw new HttpError(400, 'Enter the corrected issued quantity (0 or more)');
    }

    await conn.beginTransaction();
    const [[demo]] = await conn.query('SELECT * FROM demo_requests WHERE id = ? FOR UPDATE', [req.params.id]);
    if (!demo) throw new HttpError(404, 'Demo request not found');
    if (!(await m.canApproveDemo(conn, req.user, demo))) throw new HttpError(403, 'You do not have approval access');
    if (!demo.stock_issued_at) throw new HttpError(400, 'No stock has been issued for this demo');
    if (['REJECTED', 'COMPLETED'].includes(demo.status)) throw new HttpError(400, `Demo is ${demo.status}`);
    // CHANGED (Package G): demo_item_id chooses the product row (default: the first product)
    const allItems = await demoStock.itemsOf(conn, demo.id);
    const demoItemId = req.body && req.body.demo_item_id ? Number(req.body.demo_item_id) : null;
    const product = demoItemId ? allItems.find((i) => Number(i.demo_item_id) === demoItemId) : allItems[0];
    if (!product) throw new HttpError(400, 'Product row not found on this demo');
    if (demoStock.isBaseUnit(product)) {
      throw new HttpError(400, 'This demo is in the base unit: change the customer allocations and the stock follows automatically');
    }

    const result = await demoStock.adjustIssued(conn, demo, qty, {
      reason, userId: req.user.id, confirmNegative: stockQuery.isConfirmed(req.body.confirm_negative_stock),
      demoItemId: product.demo_item_id,
    });
    if (!result) throw new HttpError(400, `The issued quantity is already ${Number(product.stock_issued_qty != null ? product.stock_issued_qty : demo.stock_issued_qty)}`);
    // logged as an approver edit (existing action value) with the details in the remarks
    await m.log(conn, demo.id, req.user.id, 'EDITED_BY_ADMIN', `Stock adjusted: issued ${result.before} -> ${result.after} ${result.unit || ''}. ${reason}`);
    await conn.commit();
    res.json({ success: true, message: 'Issued stock adjusted', stock_adjustment: result });
  });
};

// -------------------------------------------------------------- ADD RESULT
// NOTE: this legacy demo-level result endpoint is superseded by the
// per-customer result flow (demoResult.controller.js). Kept only if
// something still calls POST /add-result/:id/results directly.
exports.addResult = async (req, res) => {
  const conn = await db.getConnection();
  await run(res, conn, async () => {
    const b = req.body || {};
    const files = req.files || [];

    if (!OUTCOMES.includes(b.outcome)) throw new HttpError(400, `outcome must be one of ${OUTCOMES.join(', ')}`);
    if (files.length > MAX_RESULT_PHOTOS) {
      throw new HttpError(400, `Maximum ${MAX_RESULT_PHOTOS} photos allowed per result`);
    }
    if (files.some((f) => !(f.mimetype || '').startsWith('image/'))) {
      throw new HttpError(400, 'Only image files are allowed as result photos');
    }
    const resultDate = optionalDate(b.result_date);
    const germination = optionalNumber(b.germination_pct, 'germination_pct', { min: 0, max: 100 });
    const yieldValue = optionalNumber(b.yield_value, 'yield_value', { min: 0 });
    const yieldUnit = (b.yield_unit || '').trim() || null;
    const remarks = (b.remarks || '').trim() || null;

    await conn.beginTransaction();
    const [[demo]] = await conn.query('SELECT * FROM demo_requests WHERE id = ? FOR UPDATE', [req.params.id]);
    if (!demo) throw new HttpError(404, 'Demo request not found');

    const approver = await m.canApproveDemo(conn, req.user, demo);
    const involved = demo.created_by === req.user.id || demo.field_officer_id === req.user.id;
    if (!approver && !involved) throw new HttpError(403, 'Not allowed to add a result to this demo');
    if (!RESULT_ELIGIBLE_STATUSES.includes(demo.status)) {
      throw new HttpError(400, `Results can be added only after approval (current status: ${demo.status})`);
    }
    if (demo.results_count >= MAX_RESULTS) {
      throw new HttpError(400, `Maximum ${MAX_RESULTS} results already submitted`);
    }

    const resultNo = demo.results_count + 1;
    const photos = await m.uploadResultPhotos(files);

    await conn.query(
      `INSERT INTO demo_results
        (demo_id, result_no, result_date, outcome, germination_pct, yield_value, yield_unit, remarks, photos, created_by)
       VALUES (?,?,COALESCE(?, CURDATE()),?,?,?,?,?,?,?)`,
      [
        demo.id, resultNo, resultDate, b.outcome,
        germination, yieldValue, yieldUnit,
        remarks, JSON.stringify(photos), req.user.id,
      ]
    );

    const newStatus = resultNo >= MAX_RESULTS ? 'COMPLETED' : 'IN_PROGRESS';
    await conn.query('UPDATE demo_requests SET results_count = ?, status = ? WHERE id = ?', [resultNo, newStatus, demo.id]);
    await m.log(conn, demo.id, req.user.id, 'RESULT_ADDED', `Result ${resultNo} of ${MAX_RESULTS} (${b.outcome})`);
    const approverIds = await m.getApproverIds(conn, req.user.id);
    await conn.commit();

    const notifyIds = [...approverIds, demo.created_by, demo.field_officer_id]
      .filter((id) => id && id !== req.user.id);
    m.notifyUsers(notifyIds, {
      demoId: demo.id,
      type: 'DEMO_RESULT',
      title: `Demo result ${resultNo} of ${MAX_RESULTS}`,
      message: `${demo.demo_no}: ${b.outcome}${newStatus === 'COMPLETED' ? ' (demo closed)' : ''}`,
    }).catch((e) => console.error('[demo notify]', e));

    res.status(201).json({
      success: true,
      message: newStatus === 'COMPLETED' ? `Result ${MAX_RESULTS} saved. Demo closed.` : `Result ${resultNo} saved`,
      data: {
        result_no: resultNo,
        status: newStatus,
        remaining: MAX_RESULTS - resultNo,
        photo_count: photos.length,
      },
    });
  });
};

// --------------------------------------------------- "FROM VISIT FOLLOW-UP"
exports.followupEligible = async (req, res) => {
  await run(res, null, async () => {
    const approver = await m.canApprove(db, req.user);
    const where = ["d.status IN ('APPROVED','IN_PROGRESS')", 'd.results_count < ?'];
    const vals = [MAX_RESULTS];
    if (!approver) { where.push('(d.created_by = ? OR d.field_officer_id = ?)'); vals.push(req.user.id, req.user.id); }
    if (req.query.party_id) { where.push('d.party_id = ?'); vals.push(req.query.party_id); }

    const [rows] = await db.query(
      `SELECT d.id, d.demo_no, d.party_id, p.${PARTY_NAME_COL} AS party_name, d.demo_type,
              d.results_count, d.results_count + 1 AS next_result_no, d.followup_reminder_date, d.approved_at
         FROM demo_requests d
         LEFT JOIN ${PARTY_TABLE} p ON p.id = d.party_id
        WHERE ${where.join(' AND ')}
        ORDER BY d.approved_at DESC`,
      vals
    );
    res.json({ success: true, data: rows });
  });
};

exports.myAccess = async (req, res) => {
  await run(res, null, async () => {
    const globalApprover = await m.canApprove(db, req.user);
    const manager = await m.hasDirectReports(db, req.user.id);
    res.json({
      success: true,
      can_approve: globalApprover || manager,
      is_global_approver: globalApprover,
      is_reporting_manager: manager,
    });
  });
};

// ----------------------------------------------------------- NOTIFICATIONS
exports.myNotifications = async (req, res) => {
  await run(res, null, async () => {
    const types = m.parseTypes(req.query.types);
    const pendingOnly = req.query.pending_only === '1';
    const data = await m.listNotifications(req.user.id, {
      unreadOnly: req.query.unread === '1',
      types,
      pendingOnly,
      page: req.query.page,
      limit: req.query.limit,
    });
    const unread = await m.unreadCount(req.user.id, { types, pendingOnly });
    res.json({ success: true, data, unread_count: unread });
  });
};

exports.unreadCount = async (req, res) => {
  await run(res, null, async () => {
    const unread = await m.unreadCount(req.user.id, {
      types: m.parseTypes(req.query.types),
      pendingOnly: req.query.pending_only === '1',
    });
    res.json({ success: true, unread_count: unread });
  });
};

exports.markAllNotificationsRead = async (req, res) => {
  await run(res, null, async () => {
    await m.markAllRead(req.user.id, { types: m.parseTypes(req.query.types) });
    res.json({ success: true });
  });
};

exports.markNotificationRead = async (req, res) => {
  await run(res, null, async () => {
    const n = await m.markRead(req.user.id, req.params.nid);
    if (!n) throw new HttpError(404, 'Notification not found');
    res.json({ success: true });
  });
};



exports.fieldOfficers = async (req, res) => {
  await run(res, null, async () => {
    const rows = await m.getFieldOfficers(db);
    res.json({ success: true, data: rows });
  });
};
exports.partyDropdown = async (req, res) => {
  await run(res, null, async () => {
    const rows = await m.getPartyDropdown(db);
    res.json({ success: true, data: rows });
  });
};

// ------------------------------------------- EMPLOYEE: MY APPROVED DEMOS
exports.myApprovedDemos = async (req, res) => {
  await run(res, null, async () => {
    let targetId = req.user.id;
    const requested = Number(req.query.employee_id);
    if (requested && requested !== req.user.id) {
      if (!(await m.canApprove(db, req.user))) {
        throw new HttpError(403, 'You can only view your own approved demos');
      }
      targetId = requested;
    }

    const rows = await m.getMyApprovedDemos(db, targetId, {
      partyId: req.query.party_id,
      search: (req.query.search || '').trim(),
      page: req.query.page,
      limit: req.query.limit,
    });
    res.json({ success: true, data: rows, max_results: MAX_RESULTS, max_result_photos: MAX_RESULT_PHOTOS });
  });
};

// ----------------------------------------------- RESULTS OF ONE DEMO
exports.getDemoResults = async (req, res) => {
  await run(res, null, async () => {
    const [[demo]] = await db.query(
      'SELECT id, demo_no, status, results_count, created_by, field_officer_id FROM demo_requests WHERE id = ?',
      [req.params.id]
    );
    if (!demo) throw new HttpError(404, 'Demo request not found');

    const approver = await m.canApproveDemo(db, req.user, demo);
    const involved = demo.created_by === req.user.id || demo.field_officer_id === req.user.id;
    if (!approver && !involved) throw new HttpError(403, 'Not allowed to view results of this demo');

    const results = await m.getResultsForDemo(db, demo.id);
    res.json({
      success: true,
      data: {
        demo_id: demo.id,
        demo_no: demo.demo_no,
        status: demo.status,
        results_count: demo.results_count,
        max_results: MAX_RESULTS,
        results,
      },
    });
  });
};

// ------------------------------------------------- ADMIN: ALL RESULTS
exports.listAllResults = async (req, res) => {
  await run(res, null, async () => {
    if (!(await m.canApprove(db, req.user))) {
      throw new HttpError(403, 'You do not have access to view all demo results');
    }
    const q = req.query;
    if (q.outcome && !OUTCOMES.includes(q.outcome)) {
      throw new HttpError(400, `outcome must be one of ${OUTCOMES.join(', ')}`);
    }
    optionalDate(q.from);
    optionalDate(q.to);

    const out = await m.listAllResults(
      db,
      {
        demoId: q.demo_id,
        partyId: q.party_id,
        employeeId: q.employee_id,
        outcome: q.outcome,
        from: q.from,
        to: q.to,
        search: (q.search || '').trim(),
      },
      { page: q.page, limit: q.limit }
    );
    res.json({ success: true, data: out.rows, summary: out.summary, page: out.page, limit: out.limit });
  });
};

exports.pendingApprovalCount = async (req, res) => {
  await run(res, null, async () => {
    res.json({ success: true, pending_count: await m.pendingApprovalCount(db, req.user) });
  });
};

// GET /api/demo-requests/eligible-customers?type=DISTRIBUTOR&ledger_id=..
// GET /api/demo-requests/eligible-customers?type=RETAILER&party_id=..
// GET /api/demo-requests/eligible-customers?type=FARMER&party_id=..
exports.eligibleCustomers = async (req, res) => {
  await run(res, null, async () => {
    const { type } = req.query;
    const isAdminRole = ['ADMIN', 'SUPER_ADMIN'].includes(req.user.role);

    if (type === 'DISTRIBUTOR') {
      const ledgerId = Number(req.query.ledger_id);
      if (!ledgerId) throw new HttpError(400, 'ledger_id is required');
      return res.json({ success: true, data: await m.getEligibleUnderDistributor(ledgerId, req.user.id, isAdminRole) });
    }
    if (type === 'RETAILER') {
      const partyId = Number(req.query.party_id);
      if (!partyId) throw new HttpError(400, 'party_id is required');
      return res.json({ success: true, data: await m.getEligibleUnderRetailer(partyId, req.user.id, isAdminRole) });
    }
    if (type === 'FARMER') {
      const partyId = Number(req.query.party_id);
      if (!partyId) throw new HttpError(400, 'party_id is required');
      return res.json({ success: true, data: await m.getEligibleForFarmer(partyId, req.user.id, isAdminRole) });
    }
    throw new HttpError(400, 'type must be DISTRIBUTOR, RETAILER or FARMER');
  });
};

// GET /api/demo-requests/:id/customers
exports.getDemoCustomers = async (req, res) => {
  await run(res, null, async () => {
    const demoId = req.params.id;
    const [[demo]] = await db.query('SELECT * FROM demo_requests WHERE id = ?', [demoId]);
    if (!demo) throw new HttpError(404, 'Demo request not found');

    const approver = await m.canApproveDemo(db, req.user, demo);
    const involved = demo.created_by === req.user.id || demo.field_officer_id === req.user.id;
    if (!approver && !involved) throw new HttpError(403, 'Not allowed to view this demo');

    const includeRemoved = req.query.include_removed === '1' && approver;
    // CHANGED (Package G): each row carries its quantity per product; the summary is per product
    const rows = m.attachItemAllocations(
      await m.getDemoCustomers(demoId, { includeRemoved }),
      await m.getAllocRows(db, demoId)
    );
    const allocation = await m.allocationSummary(db, demoId, { throwOnExcess: false });

    res.json({ success: true, data: rows, allocation });
  });
};

exports.myNotifications = async (req, res) => {
  await run(res, null, async () => {
    const types = m.parseTypes(req.query.types);
    const pendingOnly = req.query.pending_only === '1';
    const unreadOnly = req.query.unread === '1';
    const data = await m.listNotifications(req.user.id, {
      unreadOnly,
      types,
      pendingOnly,
      page: req.query.page,
      limit: req.query.limit,
    });
    const unread = await m.unreadCount(req.user.id, { types, pendingOnly });
    const total = await m.notificationTotal(req.user.id, { unreadOnly, types, pendingOnly });
    res.json({ success: true, data, unread_count: unread, total });
  });
};

exports.deleteNotification = async (req, res) => {
  await run(res, null, async () => {
    const n = await m.deleteNotification(req.user.id, req.params.nid);
    if (!n) throw new HttpError(404, 'Notification not found');
    res.json({ success: true });
  });
};

exports.deleteAllNotifications = async (req, res) => {
  await run(res, null, async () => {
    const types = m.parseTypes(req.query.types);
    if (!types.length) throw new HttpError(400, 'types is required');
    const deleted = await m.deleteAllNotifications(req.user.id, { types });
    res.json({ success: true, deleted });
  });
};

// ---------------------------------------------------------------- GET ONE
// exports.getDemo = async (req, res) => {
//   await run(res, null, async () => {
//     const demo = await m.getDemoFull(db, req.params.id);
//     if (!demo) throw new HttpError(404, 'Demo request not found');
//     const approver = await m.canApprove(db, req.user);
//     const involved = demo.created_by === req.user.id || demo.field_officer_id === req.user.id;
//     if (!approver && !involved) throw new HttpError(403, 'Not allowed to view this demo');
//     res.json({ success: true, data: demo, can_approve: approver });
//   });
// };

// exports.addResult = async (req, res) => {
//   const conn = await db.getConnection();
//   await run(res, conn, async () => {
//     const b = req.body;
//     if (!OUTCOMES.includes(b.outcome)) throw new HttpError(400, `outcome must be one of ${OUTCOMES.join(', ')}`);
//     const resultDate = b.result_date || new Date().toISOString().slice(0, 10);

//     await conn.beginTransaction();
//     // row lock: two simultaneous submissions cannot both take the same slot
//     const [[demo]] = await conn.query('SELECT * FROM demo_requests WHERE id = ? FOR UPDATE', [req.params.id]);
//     if (!demo) throw new HttpError(404, 'Demo request not found');

//     const approver = await m.canApprove(conn, req.user);
//     const involved = demo.created_by === req.user.id || demo.field_officer_id === req.user.id;
//     if (!approver && !involved) throw new HttpError(403, 'Not allowed to add a result to this demo');
//     if (!['APPROVED', 'IN_PROGRESS'].includes(demo.status)) {
//       throw new HttpError(400, `Results can be added only after approval (current status: ${demo.status})`);
//     }
//     if (demo.results_count >= MAX_RESULTS) throw new HttpError(400, `Maximum ${MAX_RESULTS} results already submitted`);

//     const resultNo = demo.results_count + 1;
//     const photos = await m.uploadResultPhotos(req.files); // array of MinIO object paths

//     await conn.query(
//       `INSERT INTO demo_results
//         (demo_id, result_no, result_date, outcome, germination_pct, yield_value, yield_unit, remarks, photos, created_by)
//        VALUES (?,?,?,?,?,?,?,?,?,?)`,
//       [
//         demo.id, resultNo, resultDate, b.outcome,
//         b.germination_pct || null, b.yield_value || null, b.yield_unit || null,
//         b.remarks || null, JSON.stringify(photos), req.user.id,
//       ]
//     );

//     const newStatus = resultNo >= MAX_RESULTS ? 'COMPLETED' : 'IN_PROGRESS';
//     await conn.query('UPDATE demo_requests SET results_count = ?, status = ? WHERE id = ?', [resultNo, newStatus, demo.id]);
//     await m.log(conn, demo.id, req.user.id, 'RESULT_ADDED', `Result ${resultNo} of ${MAX_RESULTS} (${b.outcome})`);
//     const approverIds = await m.getApproverIds(conn, req.user.id);
//     await conn.commit();

//     m.notifyUsers([...approverIds, demo.created_by], {
//       demoId: demo.id,
//       type: 'DEMO_RESULT',
//       title: `Demo result ${resultNo} of ${MAX_RESULTS}`,
//       message: `${demo.demo_no}: ${b.outcome}${newStatus === 'COMPLETED' ? ' (demo closed)' : ''}`,
//     }).catch((e) => console.error('[demo notify]', e));

//     res.status(201).json({
//       success: true,
//       message: newStatus === 'COMPLETED' ? 'Result 3 saved. Demo closed.' : `Result ${resultNo} saved`,
//       data: { result_no: resultNo, status: newStatus, remaining: MAX_RESULTS - resultNo },
//     });
//   });
// };