// models/product-demo/demoProgress.model.js
// NEW (22 Dec 2026, product-wise demo results)
//
// Results are recorded per customer PER PRODUCT. This file holds the rules every result, form,
// tracking and progress path uses, so the APK, the CRM and the reports all agree:
//
// - Each product's progress for a customer = its result rows (demo_results with that
//   demo_item_id). The stored copy is demo_customer_item_allocations.results_count /
//   result_status, refreshed on every result and every allocation / product edit.
// - Products that need results for a customer ("applicable"): products the customer received a
//   quantity of (allocated_qty > 0), plus any product that already has results. A customer with
//   no product-wise quantity at all (older demos) keeps the old behaviour: the FIRST product.
// - Customer summary (demo_request_customers.results_count / result_status, read by older
//   screens, Today's Priority, lists): results_count = the LOWEST count among its applicable
//   products; COMPLETED only when every applicable product has all results; IN_PROGRESS once
//   any product has a result.
// - The crop of a product's Result 2 / 3 = demo_request_items.result_crop_id (the stock item's
//   crop, or the crop the employee chose for that product when its stock item has none).
// - A result row saved before this change (demo_item_id NULL) counts on the first product, the
//   same rule the migration backfill uses.
const { HttpError } = require('./httpError');

const MAX_RESULTS = 3;
const statusFor = (n) => (n >= MAX_RESULTS ? 'COMPLETED' : n > 0 ? 'IN_PROGRESS' : 'PENDING');
const toNum = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

// every product of a demo, oldest first, with its result crop and its stock item's crop
async function demoItems(conn, demoId) {
  const [rows] = await conn.query(
    `SELECT i.id, i.stock_item_id, i.item_name, i.qty, i.unit, i.result_crop_id,
            s.crop_id AS stock_crop_id, rc.crop_name AS result_crop_name, sc.crop_name AS stock_crop_name
       FROM demo_request_items i
       LEFT JOIN stock_items s ON s.id = i.stock_item_id
       LEFT JOIN crops rc ON rc.id = i.result_crop_id
       LEFT JOIN crops sc ON sc.id = s.crop_id
      WHERE i.demo_id = ?
      ORDER BY i.id`,
    [demoId]
  );
  return rows;
}

// result rows per product of one customer: Map demo_item_id -> { n, max }
async function resultCounts(conn, customerId, firstItemId) {
  const [rows] = await conn.query(
    `SELECT demo_item_id, COUNT(*) AS n, MAX(result_no) AS max_no
       FROM demo_results WHERE demo_request_customer_id = ?
      GROUP BY demo_item_id`,
    [customerId]
  );
  const out = new Map();
  for (const r of rows) {
    const key = r.demo_item_id === null || r.demo_item_id === undefined ? firstItemId : Number(r.demo_item_id);
    if (key === null) continue;
    const prev = out.get(key) || { n: 0, max: 0 };
    out.set(key, { n: prev.n + Number(r.n), max: Math.max(prev.max, Number(r.max_no) || 0) });
  }
  return out;
}

/**
 * Every product of the demo for ONE customer:
 * [{ demo_item_id, item_name, qty, unit, crop_id, crop_name, stock_crop_id, allocated_qty,
 *    results_count, next_result_no, result_status, applicable }]
 * opts.items: demoItems() already read; opts.cust: the demo_request_customers row
 */
async function customerProducts(conn, demoId, customerId, { items = null, cust = null } = {}) {
  const list = items || (await demoItems(conn, demoId));
  if (!list.length) return [];
  const firstId = Number(list[0].id);
  let c = cust;
  if (!c) {
    const [[row]] = await conn.query('SELECT id, allocated_qty FROM demo_request_customers WHERE id = ? AND demo_id = ?', [customerId, demoId]);
    c = row || { allocated_qty: null };
  }
  const [allocs] = await conn.query(
    'SELECT demo_item_id, allocated_qty FROM demo_customer_item_allocations WHERE demo_customer_id = ? AND demo_id = ?',
    [customerId, demoId]
  );
  const allocByItem = new Map(allocs.map((a) => [Number(a.demo_item_id), toNum(a.allocated_qty)]));
  // a customer saved by the code before Package G has its quantity only on the customer row:
  // it belongs to the first product (Package G rule)
  if (!allocs.length && toNum(c.allocated_qty) !== null) allocByItem.set(firstId, toNum(c.allocated_qty));
  const counts = await resultCounts(conn, customerId, firstId);

  const out = list.map((it) => {
    const id = Number(it.id);
    const n = counts.has(id) ? counts.get(id).n : 0;
    const qty = allocByItem.has(id) ? allocByItem.get(id) : null;
    return {
      demo_item_id: id,
      stock_item_id: toNum(it.stock_item_id),
      item_name: it.item_name,
      qty: toNum(it.qty),
      unit: it.unit,
      crop_id: toNum(it.result_crop_id),
      crop_name: it.result_crop_name || null,
      stock_crop_id: toNum(it.stock_crop_id),
      allocated_qty: qty,
      results_count: n,
      next_result_no: n >= MAX_RESULTS ? null : n + 1,
      result_status: statusFor(n),
      applicable: (qty !== null && qty > 0) || n > 0,
    };
  });
  if (!out.some((p) => p.applicable)) out[0].applicable = true; // older demo: the first product
  return out;
}

const productLabel = (p) => p.item_name || `product ${p.demo_item_id}`;

/**
 * The product a result / form / tracking request is for.
 * rawItemId given (new APK / CRM): that product; it must be on the demo and need results.
 * Not given (older APK): the customer's only applicable product; refused when there are several,
 * so an older app can never mix the results of different products.
 */
async function resolveProduct(conn, demoId, customerId, rawItemId, opts = {}) {
  const products = await customerProducts(conn, demoId, customerId, opts);
  if (!products.length) throw new HttpError(400, 'This demo has no products');
  if (rawItemId !== undefined && rawItemId !== null && rawItemId !== '') {
    const id = Number(rawItemId);
    const p = Number.isInteger(id) && id > 0 ? products.find((x) => x.demo_item_id === id) : null;
    if (!p) throw new HttpError(404, 'This product is not part of this demo');
    if (!p.applicable) throw new HttpError(400, `${productLabel(p)} has no quantity allocated to this customer, so it has no results`);
    return { product: p, products };
  }
  const applicable = products.filter((p) => p.applicable);
  if (applicable.length === 1) return { product: applicable[0], products };
  throw new HttpError(
    409,
    `This customer has ${applicable.length} products in this demo (${applicable.map(productLabel).join(', ')}). `
      + 'Results are recorded separately for each product. Please update the app to the latest version to submit them.'
  );
}

/**
 * Re-computes and stores one customer's progress per product and its summary.
 * Product rows the customer has no allocation row for get one when they need results
 * (allocated_qty NULL — no quantity is added; a customer with no rows at all gets its older
 * total on the first product, the same rule as ensureAllocRows).
 * Returns { products, results_count, result_status }
 */
async function refreshCustomerProgress(conn, demoId, customerId, { items = null } = {}) {
  const list = items || (await demoItems(conn, demoId));
  const [[cust]] = await conn.query('SELECT id, allocated_qty FROM demo_request_customers WHERE id = ? AND demo_id = ?', [customerId, demoId]);
  if (!cust || !list.length) return { products: [], results_count: 0, result_status: 'PENDING' };
  const products = await customerProducts(conn, demoId, customerId, { items: list, cust });
  const [rows] = await conn.query(
    'SELECT id, demo_item_id FROM demo_customer_item_allocations WHERE demo_customer_id = ? AND demo_id = ?',
    [customerId, demoId]
  );
  const rowByItem = new Map(rows.map((r) => [Number(r.demo_item_id), Number(r.id)]));
  const noRows = rows.length === 0;
  for (const p of products) {
    if (rowByItem.has(p.demo_item_id)) {
      await conn.query(
        'UPDATE demo_customer_item_allocations SET results_count = ?, result_status = ? WHERE id = ?',
        [p.results_count, p.result_status, rowByItem.get(p.demo_item_id)]
      );
    } else if (p.applicable) {
      const qty = noRows && p.demo_item_id === Number(list[0].id) ? toNum(cust.allocated_qty) : null;
      await conn.query(
        `INSERT INTO demo_customer_item_allocations
           (demo_id, demo_customer_id, demo_item_id, allocated_qty, results_count, result_status, created_by)
         VALUES (?,?,?,?,?,?,NULL)`,
        [demoId, customerId, p.demo_item_id, qty, p.results_count, p.result_status]
      );
    }
  }
  const applicable = products.filter((p) => p.applicable);
  const count = applicable.length ? Math.min(...applicable.map((p) => p.results_count)) : 0;
  let status = 'PENDING';
  if (applicable.length && applicable.every((p) => p.result_status === 'COMPLETED')) status = 'COMPLETED';
  else if (products.some((p) => p.results_count > 0)) status = 'IN_PROGRESS';
  await conn.query(
    'UPDATE demo_request_customers SET results_count = ?, result_status = ? WHERE id = ? AND demo_id = ?',
    [count, status, customerId, demoId]
  );
  return { products, results_count: count, result_status: status };
}

// after products / quantities of a demo were edited: every active customer's progress again
async function refreshAllCustomers(conn, demoId) {
  const items = await demoItems(conn, demoId);
  const [custs] = await conn.query('SELECT id FROM demo_request_customers WHERE demo_id = ? AND is_removed = 0', [demoId]);
  for (const c of custs) await refreshCustomerProgress(conn, demoId, Number(c.id), { items });
  return custs.length;
}

// results or field tracks recorded for one product row (it may not be removed or swapped then)
async function itemHasResults(conn, demoItemId) {
  const [[r]] = await conn.query(
    `SELECT (SELECT COUNT(*) FROM demo_results WHERE demo_item_id = ?)
          + (SELECT COUNT(*) FROM demo_field_tracks WHERE demo_item_id = ?) AS n`,
    [demoItemId, demoItemId]
  );
  return Number(r && r.n) > 0;
}

// demo_requests.crop_id follows the FIRST product's result crop (older screens, list filters)
async function syncDemoCrop(conn, demoId) {
  const [[first]] = await conn.query(
    'SELECT result_crop_id FROM demo_request_items WHERE demo_id = ? ORDER BY id LIMIT 1',
    [demoId]
  );
  if (!first) return;
  await conn.query('UPDATE demo_requests SET crop_id = ? WHERE id = ?', [first.result_crop_id === undefined ? null : first.result_crop_id, demoId]);
}

module.exports = {
  MAX_RESULTS, statusFor, productLabel,
  demoItems, customerProducts, resolveProduct, refreshCustomerProgress, refreshAllCustomers,
  itemHasResults, syncDemoCrop,
};
