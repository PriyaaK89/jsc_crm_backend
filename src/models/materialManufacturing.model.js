const db = require("../config/db");
const VC = require("../utils/voucherCancel"); // NEW (Dec 2026)
// NEW (stock-ledger)
const stockQuery = require("../services/stock/stockQuery");
const idempotency = require("../utils/idempotency");

// thrown for a request the user can correct (400), e.g. a missing co-product batch
class ManufacturingInputError extends Error {
  constructor(message, field) {
    super(message);
    this.status = 400;
    this.field = field;
  }
}

// const getStockItemsDropdown = async () => {
//   const [rows] = await db.query(
//     ` SELECT id, item_name, unit_id, base_unit_value, bulk_unit_id,
//         bulk_unit_value FROM stock_items WHERE is_active = 1 ORDER BY item_name ASC `,
//   );

//   return rows;
// };

// =============================
// GET STOCK ITEMS FOR DROPDOWN (id, name, rate, base/bulk unit info)
// =============================

const getStockItemsDropdown = async (hiddenGroupIds = []) => {
  const hiddenSql = hiddenGroupIds.length ? `WHERE si.stock_group_id NOT IN (?)` : ``;
  const hiddenParam = hiddenGroupIds.length ? [hiddenGroupIds] : [];

  const [rows] = await db.query(
    `
        SELECT
            si.id,
            si.item_name,
            si.crop_id, cr.crop_name,
            si.unit_id, u.symbol AS base_unit_name, si.base_unit_value,
            si.bulk_unit_id, bu.symbol AS bulk_unit_name, si.bulk_unit_value,
            si.stock_group_id, -- NEW (Package G): the Stock Group filter of the item rows
            sg.name AS stock_group_name,
            os.rate

        FROM stock_items si
        LEFT JOIN crops cr ON cr.id = si.crop_id 
        LEFT JOIN units u ON si.unit_id = u.id
        LEFT JOIN units bu ON si.bulk_unit_id = bu.id
        LEFT JOIN stock_groups sg ON si.stock_group_id = sg.id

        LEFT JOIN (
            SELECT t1.stock_item_id, t1.rate
            FROM stock_item_opening_stock t1
            INNER JOIN (
                SELECT stock_item_id, MAX(id) AS max_id
                FROM stock_item_opening_stock
                GROUP BY stock_item_id
            ) latest
                ON latest.stock_item_id = t1.stock_item_id
                AND latest.max_id = t1.id
        ) os
            ON os.stock_item_id = si.id

        ${hiddenSql}

        ORDER BY si.item_name ASC
    `,
    hiddenParam
  );

  return rows;
};
// const getStockItemsDropdown = async () => {
//   const [rows] = await db.query(`
//         SELECT
//             si.id,
//             si.item_name,
//             si.crop_id, cr.crop_name,
//             si.unit_id, u.symbol AS base_unit_name, si.base_unit_value,
//             si.bulk_unit_id, bu.symbol AS bulk_unit_name, si.bulk_unit_value,
//             sg.name AS stock_group_name,
//             os.rate

//         FROM stock_items si
//         LEFT JOIN crops cr ON cr.id = si.crop_id 
//         LEFT JOIN units u ON si.unit_id = u.id
//         LEFT JOIN units bu ON si.bulk_unit_id = bu.id
//         LEFT JOIN stock_groups sg ON si.stock_group_id = sg.id

//         LEFT JOIN (
//             SELECT t1.stock_item_id, t1.rate
//             FROM stock_item_opening_stock t1
//             INNER JOIN (
//                 SELECT stock_item_id, MAX(id) AS max_id
//                 FROM stock_item_opening_stock
//                 GROUP BY stock_item_id
//             ) latest
//                 ON latest.stock_item_id = t1.stock_item_id
//                 AND latest.max_id = t1.id
//         ) os
//             ON os.stock_item_id = si.id

//         ORDER BY si.item_name ASC
//     `);

//   return rows;
// };

// CHANGED (stock-ledger): same query, now in services/stock/stockQuery.js.
// includeNegative = false (default) keeps today's result (batches above zero) for transfer,
// manufacturing, purchase and debit note screens; the sale forms ask for negatives too.
const getStockItemBatches = async (itemId, godownId, { includeNegative = false } = {}) =>
  stockQuery.batchBalances(db, itemId, godownId, { includeNegative });

// opts: { userId, requestKey } — requestKey stops a repeated request from posting twice
const createManufacturing = async (data, opts = {}) => {
  const connection = await db.getConnection();

  try {
    await connection.beginTransaction();

    // NEW (stock-ledger): same request again -> first result, nothing posted again
    const idem = await idempotency.claim(connection, "MANUFACTURING", opts.requestKey, opts.userId);
    if (idem.replay) {
      await connection.commit();
      return { success: true, manufacturingId: idem.replay.reference_id, duplicate_submit: true };
    }

    const [result] = await connection.query(
      `
           INSERT INTO manufacturing_entries (
    entry_date,
    finished_item_id,
    finished_godown_id,
    produced_qty,
    batch_no,
    mfg_date,
    expiry_date,
    total_component_cost,
    total_additional_cost,
    total_cost,
    effective_rate,
    narration,
    created_by
)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
      [
        data.entry_date,
        data.finished_item_id,
        data.finished_godown_id,
        data.produced_qty,
        data.batch_no,
        data.mfg_date,
        data.expiry_date,
        data.total_component_cost,
        data.total_additional_cost,
        data.total_cost,
        data.effective_rate,
        data.narration || null,
        data.created_by || opts.userId || null,
      ],
    );

    const manufacturingId = result.insertId;

    for (const item of data.components) {
      await connection.query(
        `
    INSERT INTO manufacturing_components (
        manufacturing_id,
        item_id,
        godown_id,
        qty,
        unit_id,
        rate,
        amount
    )
    VALUES (?, ?, ?, ?, ?, ?, ?)
`,
        [
          manufacturingId,
          item.item_id,
          item.godown_id,
          item.qty,
          item.unit_id,
          item.rate,
          item.amount,
        ],
      );

      // STOCK OUT

      await connection.query(
        `
    INSERT INTO stock_transactions (
        transaction_type,
        reference_type,
        reference_id,
        transaction_date,
        stock_item_id,
        godown_id,
        batch_no,
        unit_id,
        qty_out,
        rate,
        amount
    )
    VALUES (
        'MANUFACTURING_CONSUMPTION',
        'manufacturing_entries',
        ?, ?, ?, ?, ?, ?, ?, ?, ?
    )
`,
        [
          manufacturingId,
          data.entry_date,
          item.item_id,
          item.godown_id,
          item.batch_no || null,
          item.unit_id,
          item.qty,
          item.rate,
          item.amount,
        ],
      );
    }

    // =========================
    // CO PRODUCTS
    // =========================

    // CHANGED (stock-ledger): co-products are now added to stock in their own godown, with
    // their own batch (never the finished product's). Batch is required only when the
    // co-product item maintains batches.
    if (data.coproducts?.length) {
      for (const [index, item] of data.coproducts.entries()) {
        const [[cpItem]] = await connection.query(
          `SELECT id, item_name, maintain_in_batches, track_mfg_date, use_expiry_dates
           FROM stock_items WHERE id = ?`,
          [item.item_id],
        );
        if (!cpItem) {
          throw new ManufacturingInputError(`Co-product item ${item.item_id} not found`, `coproducts.${index}.item_id`);
        }
        const keepsBatches = Number(cpItem.maintain_in_batches) === 1;
        const cpBatch = keepsBatches && item.batch_no ? String(item.batch_no).trim() : null;
        if (keepsBatches && !cpBatch) {
          throw new ManufacturingInputError(
            `Batch number is required for co-product "${cpItem.item_name}" because it maintains batches`,
            `coproducts.${index}.batch_no`,
          );
        }
        const cpMfg = keepsBatches && Number(cpItem.track_mfg_date) === 1 ? item.mfg_date || null : null;
        const cpExpiry = keepsBatches && Number(cpItem.use_expiry_dates) === 1 ? item.expiry_date || null : null;

        const [cpResult] = await connection.query(
          `
                    INSERT INTO manufacturing_coproducts (
                        manufacturing_id,
                        item_id,
                        godown_id,
                        qty,
                        cost_allocation_percent,
                        unit_id,
                        rate,
                        amount,
                        batch_no,
                        mfg_date,
                        expiry_date,
                        stock_posted
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
                `,
          [
            manufacturingId,
            item.item_id,
            item.godown_id,
            item.qty,
            item.cost_allocation_percent,
            item.unit_id,
            item.rate,
            item.amount,
            cpBatch,
            cpMfg,
            cpExpiry,
          ],
        );

        // STOCK IN — one row per co-product line, referenced by the line id
        if (Number(item.qty) > 0) {
          await connection.query(
            `
    INSERT INTO stock_transactions (
        transaction_type, reference_type, reference_id, transaction_date,
        stock_item_id, godown_id, batch_no, unit_id, qty_in, rate, amount, remarks, created_by
    )
    VALUES ('MANUFACTURING_PRODUCTION', 'MANUFACTURING_COPRODUCT', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`,
            [
              cpResult.insertId,
              data.entry_date,
              item.item_id,
              item.godown_id,
              cpBatch,
              item.unit_id,
              item.qty,
              item.rate,
              item.amount,
              `Co-product of manufacturing entry ${manufacturingId}`,
              opts.userId || null,
            ],
          );
        }

        if (cpBatch) {
          await connection.query(
            `INSERT INTO stock_batches (stock_item_id, godown_id, batch_no, mfg_date, expiry_date, qty, rate, manufacturing_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               mfg_date = COALESCE(VALUES(mfg_date), stock_batches.mfg_date),
               expiry_date = COALESCE(VALUES(expiry_date), stock_batches.expiry_date)`,
            [item.item_id, item.godown_id, cpBatch, cpMfg, cpExpiry, item.qty, item.rate, manufacturingId],
          );
        }
      }
    }

    // =========================
    // ADDITIONAL COSTS
    // =========================

    if (data.additional_costs?.length) {
      for (const cost of data.additional_costs) {
        await connection.query(
          `
                    INSERT INTO manufacturing_additional_costs (
                        manufacturing_id,
                        ledger_id,
                        amount
                    )
                    VALUES (?, ?, ?)
                `,
          [manufacturingId, cost.ledger_id, cost.amount],
        );
      }
    }

    // =========================
    // FINISHED PRODUCT STOCK IN
    // =========================

    await connection.query(
      `
    INSERT INTO stock_transactions (
        transaction_type,
        reference_type,
        reference_id,
        transaction_date,
        stock_item_id,
        godown_id,
        batch_no,
        unit_id,
        qty_in,
        rate,
        amount
    )
    VALUES (
        'MANUFACTURING_PRODUCTION',
        'manufacturing_entries',
        ?, ?, ?, ?, ?, ?, ?, ?, ?
    )
`,
      [
        manufacturingId,
        data.entry_date,
        data.finished_item_id,
        data.finished_godown_id,
        data.batch_no,
        data.finished_unit_id,
        data.produced_qty,
        data.effective_rate,
        data.total_cost,
      ],
    );

    // =========================
    // BATCH ENTRY
    // =========================

    await connection.query(
      `
    INSERT INTO stock_batches (
        stock_item_id,
        godown_id,
        batch_no,
        mfg_date,
        expiry_date,
        qty,
        rate,
        manufacturing_id
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
`,
      [
        data.finished_item_id,
        data.finished_godown_id,
        data.batch_no,
        data.mfg_date,
        data.expiry_date,
        data.produced_qty,
        data.effective_rate,
        manufacturingId,
      ],
    );

    await idempotency.complete(connection, "MANUFACTURING", idem.key, manufacturingId, { manufacturingId });
    await connection.commit();

    return {
      success: true,
      manufacturingId,
    };
  } catch (error) {
    await connection.rollback();

    throw error;
  } finally {
    connection.release();
  }
};

const getAvailableStock = async (itemId, godownId, batchNo = null) => {
  let query = `
        SELECT
            COALESCE(SUM(qty_in), 0)
            -
            COALESCE(SUM(qty_out), 0)
            AS available_stock
        FROM stock_transactions
        WHERE stock_item_id = ?
        AND godown_id = ?
        AND ${VC.activeStock("stock_transactions")}
    `; // NEW (Dec 2026): cancelled vouchers' stock does not count
  const params = [itemId, godownId];
  if (batchNo) {
    query += `
            AND batch_no = ?
        `;
    params.push(batchNo);
  }

  const [rows] = await db.query(query, params);

  return rows[0];
};

const getManufacturingReport = async ({
  filter_type,
  item_id,
  godown_id,
  search = "",
  page = 1,
  limit = 10,
}) => {
  let whereConditions = [];
  let params = [];

  // =========================
  // FILTERS
  // =========================

  if (filter_type === "ITEM_WISE") {
    whereConditions.push(`me.finished_item_id = ?`);
    params.push(item_id);
  }

  if (filter_type === "GODOWN_WISE") {
    whereConditions.push(`me.finished_godown_id = ?`);
    params.push(godown_id);
  }

  // =========================
  // SEARCH FILTER
  // =========================

  if (search) {
    whereConditions.push(`
      (
        si.item_name LIKE ?
        OR g.godown_name LIKE ?
        OR me.batch_no LIKE ?
      )
    `);

    params.push(`%${search}%`);
    params.push(`%${search}%`);
    params.push(`%${search}%`);
  }

  // =========================
  // FINAL WHERE CONDITION
  // =========================

  let whereClause = "";

  if (whereConditions.length > 0) {
    whereClause = `WHERE ${whereConditions.join(" AND ")}`;
  }

  // =========================
  // PAGINATION
  // =========================

  const offset = (page - 1) * limit;

  // =========================
  // TOTAL COUNT QUERY
  // =========================

  const [countResult] = await db.query(
    `
      SELECT COUNT(*) AS total_records

      FROM manufacturing_entries me

      LEFT JOIN stock_items si
        ON si.id = me.finished_item_id

      LEFT JOIN godowns g
        ON g.id = me.finished_godown_id

      ${whereClause}
    `,
    params
  );

  const total_records = countResult[0].total_records;

  // =========================
  // MAIN DATA QUERY
  // =========================

  const [rows] = await db.query(
    `
      SELECT
          me.id,
          si.item_name,
          g.godown_name AS item_godown,
          me.produced_qty AS item_qty,
          me.batch_no AS item_batch,
          me.mfg_date,
          me.expiry_date AS exp_date,
          me.total_additional_cost AS additional_cost,
          me.total_cost AS effective_cost,

          (
              me.total_cost
              -
              me.total_additional_cost
          ) AS allocation_primary_item,

          me.effective_rate,
          me.created_at

      FROM manufacturing_entries me

      LEFT JOIN stock_items si
          ON si.id = me.finished_item_id

      LEFT JOIN godowns g
          ON g.id = me.finished_godown_id

      ${whereClause}

      ORDER BY me.id DESC

      LIMIT ?
      OFFSET ?
    `,
    [...params, Number(limit), Number(offset)]
  );

  return {
    total_records,
    current_page: Number(page),
    per_page: Number(limit),
    total_pages: Math.ceil(total_records / limit),
    data: rows,
  };
};

module.exports = {
  getStockItemsDropdown,
  getStockItemBatches,
  createManufacturing,
  getAvailableStock, getManufacturingReport,
  ManufacturingInputError, // NEW (stock-ledger)
};
