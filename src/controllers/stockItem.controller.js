const db = require("../config/db");
const stockItemModel = require("../models/stockItem.model");
const { getHiddenGroupIdsForRequest } = require("../utils/stockVisibility");
// NEW (stock-ledger) — current stock and opening stock kept in step with the movements
const stockQuery = require("../services/stock/stockQuery");
const openingStock = require("../services/stock/openingStock");

async function resolveCropId(connection, crop_id) {
  if (crop_id === undefined || crop_id === null || crop_id === "") {
    return { ok: true, value: null };
  }
  const [rows] = await connection.query(
    "SELECT id FROM crops WHERE id = ? AND is_active = 1 LIMIT 1",
    [crop_id]
  );
  if (!rows.length) return { ok: false };
  return { ok: true, value: Number(crop_id) };
}

// CREATE STOCK ITEM COMPLETE
exports.createStockItem = async (req, res) => {
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();

    const {
      item_name, crop_id,
      stock_group_id,
      stock_category_id,
      unit_id,

      alternative_unit_id,
      alternative_unit_value,
      base_unit_value,

      bulk_unit_id,
      bulk_unit_value,
      bulk_base_value,

      is_returnable,
      returnable_percentage,

      maintain_in_batches,
      track_mfg_date,
      use_expiry_dates,
      set_standard_rates,
      enable_cost_tracking,
      gst_applicable,
      set_gst_details,
      type_of_supply,
      rate_of_duty,
      description,
      created_by,
      gst_details,
      opening_stock,
    } = req.body;

    if (!item_name) {
      return res.status(400).json({
        success: false,
        message: "Item name is required",
      });
    }

    if (!stock_group_id) {
      return res.status(400).json({
        success: false,
        message: "Stock group is required",
      });
    }

    if (!unit_id) {
      return res.status(400).json({
        success: false,
        message: "Unit is required",
      });
    }

    const trimmedItemName = item_name.trim();

    const [existingItem] = await connection.query(
      `SELECT id FROM stock_items WHERE item_name = ? LIMIT 1`,
      [trimmedItemName]
    );

    if (existingItem.length > 0) {
      await connection.rollback();
      return res.status(409).json({
        success: false,
        message: "An item with this name already exists",
      });
    }

    if (is_returnable == 1) {
      if (returnable_percentage == null || returnable_percentage === "") {
        await connection.rollback();
        return res.status(400).json({
          success: false,
          message: "Returnable percentage is required",
        });
      }

      if (
        Number(returnable_percentage) < 0 ||
        Number(returnable_percentage) > 100
      ) {
        await connection.rollback();
        return res.status(400).json({
          success: false,
          message: "Returnable percentage must be between 0 and 100",
        });
      }
    }

    const cropCheck = await resolveCropId(connection, crop_id);
    if (!cropCheck.ok) {
      await connection.rollback();
      return res.status(400).json({ success: false, message: "Invalid or inactive crop" });
    }

    // CREATE STOCK ITEM

    const [stockItemResult] = await connection.query(
      `
    INSERT INTO stock_items (

        item_name,
        stock_group_id,
        stock_category_id,crop_id,
        unit_id,

        alternative_unit_id,
        alternative_unit_value,
        base_unit_value,

        bulk_unit_id,
        bulk_unit_value,
        bulk_base_value,

           is_returnable,
   returnable_percentage,

        maintain_in_batches,
        track_mfg_date,
        use_expiry_dates,
        set_standard_rates,
        enable_cost_tracking,

        gst_applicable,
        set_gst_details,

        type_of_supply,
        rate_of_duty,

        description,
        created_by

    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
      [
        item_name,
        stock_group_id,
        stock_category_id || null,
        cropCheck.value,
        unit_id,

        alternative_unit_id || null,
        alternative_unit_value || null,
        base_unit_value || null,

        bulk_unit_id || null,
        bulk_unit_value || null,
        bulk_base_value || null,

        is_returnable || 0,
        returnable_percentage || null,

        maintain_in_batches || 0,

        maintain_in_batches == 1 ? track_mfg_date || 0 : 0,

        maintain_in_batches == 1 ? use_expiry_dates || 0 : 0,

        set_standard_rates || 0,
        enable_cost_tracking || 0,

        gst_applicable || 0,
        set_gst_details || 0,

        type_of_supply || "Goods",

        rate_of_duty || 0,

        description || null,

        created_by || null,
      ],
    );

    const stock_item_id = stockItemResult.insertId;

    if (set_gst_details && gst_details) {
      await connection.query(
        `
                INSERT INTO stock_item_gst_details (
                    stock_item_id,
                    description,
                    hsn_sac,
                    is_non_gst_goods,
                    calculation_type,
                    taxability,
                    integrated_tax,
                    central_tax,
                    state_tax
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                `,
        [
          stock_item_id,
          gst_details.gst_description || null,
          gst_details.hsn_sac || null,
          gst_details.is_non_gst_goods || 0,
          gst_details.calculation_type || "On Value",
          gst_details.taxability || null,
          gst_details.integrated_tax || 0,
          gst_details.central_tax || 0,
          gst_details.state_tax || 0,
          // gst_details.cess || 0
        ],
      );
    }


    if (opening_stock) {
      const calculatedAmount =
        Number(opening_stock.quantity || 0) * Number(opening_stock.rate || 0);

      // ==========================================
      // INSERT OPENING STOCK
      // ==========================================
      if (maintain_in_batches == 1 && !opening_stock.batch_no) {
        await connection.rollback();
        return res.status(400).json({
          success: false,
          message: "Batch number is required when batch tracking is enabled"
        });
      }

      const [openingStockResult] = await connection.query(
        `
        INSERT INTO stock_item_opening_stock (

            stock_item_id,
            godown_id,
            batch_no,
            mfg_date,
            expiry_date,
            quantity,
            rate,
            supercash_price,
            per_unit_id,
            amount

        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        [
          stock_item_id,

          opening_stock.godown_id,

          opening_stock.batch_no || null,

          maintain_in_batches == 1 && track_mfg_date == 1
            ? opening_stock.mfg_date || null
            : null,

          maintain_in_batches == 1 && use_expiry_dates == 1
            ? opening_stock.expiry_date || null
            : null,

          opening_stock.quantity || 0,

          opening_stock.rate || 0,

          opening_stock.supercash_price || 0,

          opening_stock.per_unit_id || null,

          calculatedAmount,
        ],
      );

      const openingStockId = openingStockResult.insertId;

      // ==========================================
      // INSERT STOCK TRANSACTION
      // ==========================================


      const [openingMoveResult] = await connection.query(
        ` INSERT INTO stock_transactions (
    transaction_type, reference_type, reference_id,
    stock_item_id, godown_id, batch_no, unit_id,
    qty_in, qty_out,
    rate, amount,
    transaction_date
)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) `,
        [
          'OPENING',
          'stock_item_opening_stock',
          openingStockId,
          stock_item_id,
          opening_stock.godown_id,
          opening_stock.batch_no || null,
          opening_stock.per_unit_id || unit_id,
          opening_stock.quantity || 0,
          0,
          opening_stock.rate || 0,
          calculatedAmount,
          opening_stock.transaction_date || new Date()
        ],
      );

      // ==========================================
      // INSERT INTO STOCK BATCHES
      // ==========================================

      if (maintain_in_batches == 1 && opening_stock.batch_no) {
        await connection.query(
          ` INSERT INTO stock_batches (
                stock_item_id,
                godown_id, batch_no,
                mfg_date, expiry_date,
                qty, rate )
            VALUES (?, ?, ?, ?, ?, ?, ?) `,
          [
            stock_item_id,
            opening_stock.godown_id,
            opening_stock.batch_no,
            track_mfg_date == 1 ? opening_stock.mfg_date || null : null,
            use_expiry_dates == 1 ? opening_stock.expiry_date || null : null,
            opening_stock.quantity || 0,
            opening_stock.rate || 0,
          ],
        );
      }

      // NEW (stock-ledger) — audit trail of the opening stock
      await openingStock.writeHistory(connection, {
        stock_item_id,
        opening_id: openingStockId,
        action: "CREATE",
        new_godown_id: opening_stock.godown_id,
        new_batch_no: opening_stock.batch_no || null,
        new_quantity: Number(opening_stock.quantity || 0),
        new_rate: Number(opening_stock.rate || 0),
        qty_difference: Number(opening_stock.quantity || 0),
        stock_transaction_ids: [openingMoveResult.insertId],
        remarks: "Opening stock on item creation",
        created_by: req.user ? req.user.id : null,
      });
    }
    await connection.commit();
    return res.status(201).json({
      success: true,
      message: "Stock item created successfully",
      stock_item_id,
    });
  } catch (error) {
    await connection.rollback();
    console.log("CREATE STOCK ITEM ERROR:", error);

    if (error.code === "ER_DUP_ENTRY") {
      return res.status(409).json({
        success: false,
        message: "An item with this name already exists",
      });
    }

    return res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

exports.getStockItems = async (req, res) => {
  try {
    const { search = "", page = 1, limit = 10 } = req.query;
    const hiddenGroupIds = await getHiddenGroupIdsForRequest(req);
    const result = await stockItemModel.getStockItems(search, page, limit, hiddenGroupIds);
    return res.status(200).json({
      success: true,
      totalRecords: result.totalRecords,
      totalPages: result.totalPages,
      currentPage: result.currentPage,
      limit: Number(limit),
      data: result.rows,
    });
  } catch (error) {
    console.log("GET STOCK ITEMS ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
}

exports.getStockItemById = async (req, res) => {
  try {
    const { id } = req.params;

    // CHANGED: get hidden groups for this user and pass to the model
    const hiddenGroupIds = await getHiddenGroupIdsForRequest(req);
    const stockItem = await stockItemModel.getStockItemById(id, hiddenGroupIds);

    // returns null for missing items AND for items in a hidden group,
    // so GST details / opening stock below are never fetched for hidden items
    if (!stockItem) {
      return res.status(404).json({
        success: false,
        message: "Stock item not found",
      });
    }
    const gstDetails = await stockItemModel.getGSTDetails(id);
    const openingStockRow = await stockItemModel.getOpeningStock(id);
    // NEW (stock-ledger) — current stock from the movements (opening_stock is unchanged,
    // so older APKs and other screens keep working)
    const currentStock = await stockQuery.currentStockSummary(db, stockItem);
    return res.status(200).json({
      success: true,
      data: {
        ...stockItem,
        gst_details: gstDetails || null,
        opening_stock: openingStockRow || null,
        current_stock: currentStock,
      },
    });
  } catch (error) {
    console.log("GET STOCK ITEM DETAILS ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
};

exports.updateStockItem = async (req, res) => {
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const { id } = req.params;
    const {
      item_name, crop_id,
      stock_group_id,
      stock_category_id,
      unit_id,

      alternative_unit_id,
      alternative_unit_value,
      base_unit_value,

      bulk_unit_id,
      bulk_unit_value,
      bulk_base_value,

      is_returnable,
      returnable_percentage,
      maintain_in_batches,
      track_mfg_date,
      use_expiry_dates,
      set_standard_rates,
      enable_cost_tracking,

      gst_applicable,
      set_gst_details,

      type_of_supply,
      rate_of_duty,

      description,
      updated_by,

      gst_details,
      opening_stock,
    } = req.body;

    if (!item_name || !item_name.trim()) {
      await connection.rollback();
      return res.status(400).json({
        success: false,
        message: "Item name is required",
      });
    }
    const trimmedItemName = item_name.trim();

    // --- Duplicate item_name check, excluding this item itself ---
    const [existingItem] = await connection.query(
      `SELECT id FROM stock_items WHERE item_name = ? AND id != ? LIMIT 1`,
      [trimmedItemName, id]
    );

    if (existingItem.length > 0) {
      await connection.rollback();
      return res.status(409).json({
        success: false,
        message: "An item with this name already exists",
      });
    }

    if (is_returnable == 1) {
      if (returnable_percentage == null || returnable_percentage === "" ||
        Number(returnable_percentage) < 0 || Number(returnable_percentage) > 100) {
        await connection.rollback();
        return res.status(400).json({
          success: false,
          message: "Returnable percentage must be between 0 and 100",
        });
      }
    }

    // in updateStockItem, replace the cropCheck block
    let cropCheck;
    const [[current]] = await connection.query(
      "SELECT crop_id FROM stock_items WHERE id = ?", [id]
    );
    if (!current) {
      await connection.rollback();
      return res.status(404).json({ success: false, message: "Stock item not found" });
    }

    if (crop_id != null && crop_id !== "" && Number(crop_id) === current.crop_id) {
      cropCheck = { ok: true, value: current.crop_id };   // unchanged, allow even if inactive
    } else {
      cropCheck = await resolveCropId(connection, crop_id);
    }
    if (!cropCheck.ok) {
      await connection.rollback();
      return res.status(400).json({ success: false, message: "Invalid or inactive crop" });
    }

    // UPDATE STOCK ITEM

    await connection.query(
      `
            UPDATE stock_items
            SET

                item_name = ?,
                stock_group_id = ?,
                stock_category_id = ?,  crop_id = ?,
                unit_id = ?,

                alternative_unit_id = ?,
                alternative_unit_value = ?,
                base_unit_value = ?,

                bulk_unit_id = ?,
                bulk_unit_value = ?,
                bulk_base_value = ?,

                  is_returnable = ?,
   returnable_percentage = ?,



                maintain_in_batches = ?,
                track_mfg_date = ?,
                use_expiry_dates = ?,
                set_standard_rates = ?,
                enable_cost_tracking = ?,

                gst_applicable = ?,
                set_gst_details = ?,

                type_of_supply = ?,
                rate_of_duty = ?,

                description = ?,
                updated_by = ?

            WHERE id = ?
            `,
      [
        item_name,
        stock_group_id,
        stock_category_id || null,
        cropCheck.value,
        unit_id,

        alternative_unit_id || null,
        alternative_unit_value || null,
        base_unit_value || null,

        bulk_unit_id || null,
        bulk_unit_value || null,
        bulk_base_value || null,

        is_returnable || 0,
        returnable_percentage || null,

        maintain_in_batches || 0,
        track_mfg_date || 0,
        use_expiry_dates || 0,
        set_standard_rates || 0,
        enable_cost_tracking || 0,

        gst_applicable || 0,
        set_gst_details || 0,

        type_of_supply || "Goods",
        rate_of_duty || 0,

        description || null,
        updated_by || null,

        id,
      ],
    );

    // DELETE OLD GST DETAILS

    await connection.query(
      ` DELETE FROM stock_item_gst_details WHERE stock_item_id = ? `,
      [id],
    );

    // INSERT NEW GST DETAILS

    if (set_gst_details && gst_details) {
      await connection.query(
        ` INSERT INTO stock_item_gst_details (

                    stock_item_id,
                    description,
                    hsn_sac,
                    is_non_gst_goods,
                    calculation_type,
                    taxability,
                    integrated_tax,
                    central_tax,
                    state_tax

                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                `,
        [
          id,

          gst_details.gst_description || null,
          gst_details.hsn_sac || null,
          gst_details.is_non_gst_goods || 0,
          gst_details.calculation_type || "On Value",
          gst_details.taxability || null,
          gst_details.integrated_tax || 0,
          gst_details.central_tax || 0,
          gst_details.state_tax || 0,
          // gst_details.cess || 0
        ],
      );
    }

    // CHANGED (stock-ledger) — the opening stock record is no longer deleted and re-inserted
    // (that left its stock movement behind, so a changed quantity or batch never reached
    // stock). It is updated in place; a quantity change adds an adjustment movement for the
    // difference; a godown / batch change is allowed only while no other transaction uses
    // the old one. Every change is kept in stock_opening_history.
    const opening = await openingStock.applyOpeningOnUpdate(
      connection,
      {
        id: Number(id),
        unit_id,
        maintain_in_batches,
        track_mfg_date,
        use_expiry_dates,
      },
      opening_stock || null,
      req.user ? req.user.id : null,
    );

    await connection.commit();

    return res.status(200).json({
      success: true,
      message: "Stock item updated successfully",
      opening_stock_result: opening,
    });
  } catch (error) {
    await connection.rollback();
    if (error instanceof openingStock.OpeningStockError) {
      return res.status(error.status).json({
        success: false,
        message: error.message,
        code: error.code,
        ...(error.movements ? { movements: error.movements } : {}),
      });
    }
    console.log("UPDATE STOCK ITEM ERROR:", error);

    if (error.code === "ER_DUP_ENTRY") {
      return res.status(409).json({
        success: false,
        message: "An item with this name already exists",
      });
    }

    return res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};

exports.deleteStockItem = async (req, res) => {
  try {
    const { id } = req.params;
    const result = await stockItemModel.deleteStockItem(id);

    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, message: "Stock item not found" });
    }
    return res.status(200).json({ success: true, message: "Stock item deleted successfully" });
  } catch (error) {
    console.log("DELETE STOCK ITEM ERROR:", error);

    if (error.code === "ITEM_IN_USE") {
      return res.status(409).json({
        success: false,
        message: "This item has related transactions and cannot be deleted.",
      });
    }

    return res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
};

// builds labels like "10 kg Bag" / "2 kg Pack" / "1 Litre"
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const trim2 = (n) => Number(n.toFixed(2)); // 2.00 -> 2, 0.50 -> 0.5

// One row per unit, each with its own price.
//   1 alternative unit = base_unit_value / alternative_unit_value base units
//   1 bulk unit        = bulk_base_value / bulk_unit_value base units
const buildUnitRows = (r) => {
  const rate = num(r.rate);

  const basePerAlt =
    r.alternative_unit && num(r.alternative_unit_value) > 0 && num(r.base_unit_value) > 0
      ? num(r.base_unit_value) / num(r.alternative_unit_value)
      : 0;

  const basePerBulk =
    r.bulk_unit && num(r.bulk_unit_value) > 0 && num(r.bulk_base_value) > 0
      ? num(r.bulk_base_value) / num(r.bulk_unit_value)
      : 0;

  // The rate is "per" opening_stock.per_unit_id. Convert it to a per-base-unit rate.
  let ratePerBase = rate;
  if (r.per_unit_id && r.per_unit_id === r.alternative_unit_id && basePerAlt > 0) {
    ratePerBase = rate / basePerAlt;
  } else if (r.per_unit_id && r.per_unit_id === r.bulk_unit_id && basePerBulk > 0) {
    ratePerBase = rate / basePerBulk;
  }

  const rows = [
    { unit: r.base_unit, label: `1 ${r.base_unit}`, detail: null, price: trim2(ratePerBase) },
  ];

  if (basePerAlt > 0 && r.alternative_unit !== r.base_unit) {
    rows.push({
      unit: r.alternative_unit,
      label: `1 ${r.alternative_unit}`,
      detail: `${trim2(basePerAlt)} ${r.base_unit}`,
      price: trim2(ratePerBase * basePerAlt),
    });
  }

  if (basePerBulk > 0 && r.bulk_unit !== r.base_unit && r.bulk_unit !== r.alternative_unit) {
    rows.push({
      unit: r.bulk_unit,
      label: `1 ${r.bulk_unit}`,
      detail: `${trim2(basePerBulk)} ${r.base_unit}`,
      price: trim2(ratePerBase * basePerBulk),
    });
  }

  return rows;
};

exports.getPriceList = async (req, res) => {
  try {
    const { search = "", group_id = null, page = 1, limit = 20 } = req.query;

    // CHANGED: get hidden groups for this user and pass to both model calls
    const hiddenGroupIds = await getHiddenGroupIdsForRequest(req);

    const [result, groups] = await Promise.all([
      stockItemModel.getPriceList({ search, group_id, page, limit, hiddenGroupIds }),
      stockItemModel.getPriceListGroups(hiddenGroupIds),
    ]);

    const data = result.rows.map((r) => ({
      id: r.id,
      item_name: r.item_name,
      group_id: r.stock_group_id,
      group_name: r.group_name,
      category_name: r.category_name,
      crop_id: r.crop_id,
      crop_name: r.crop_name,
      units: buildUnitRows(r),
      has_scheme: false,
      scheme_text: null,
    }));

    return res.status(200).json({
      success: true,
      totalRecords: result.totalRecords,
      totalPages: result.totalPages,
      currentPage: result.currentPage,
      limit: result.limit,
      groups,
      data,
    });
  } catch (error) {
    console.log("GET PRICE LIST ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
};

// exports.deleteStockItem = async (req, res) => {
//   try {
//     const { id } = req.params;

//     const result = await stockItemModel.deleteStockItem(id);

//     if (result.affectedRows === 0) {
//       return res.status(404).json({
//         success: false,
//         message: "Stock item not found",
//       });
//     }

//     return res.status(200).json({
//       success: true,
//       message: "Stock item deleted successfully",
//     });
//   } catch (error) {
//     console.log("DELETE STOCK ITEM ERROR:", error);

//     return res.status(500).json({
//       success: false,
//       message: "Internal server error",
//       error: error.message,
//     });
//   }
// };
