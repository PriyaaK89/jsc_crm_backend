const db = require("../config/db");
const salesModel = require("../models/sales.model");
const generateVoucherNo = require("../utils/generateVoucherNo");
const purchaseModal = require("../models/purchaseTxnMaster.model");
const { uploadFileToMinio } = require("../utils/fileUpload");
const validateVoucherDate = require("../utils/validateVoucherDate");
const adrSales = require("../services/additional-discount/adrSalesIntegration");
const { parseDateRange, DateRangeError } = require("../utils/dateRange"); // NEW

// CHANGED (stock-ledger): negative stock is always allowed after the user confirms the
// warning; the ALLOW_NEGATIVE_STOCK setting is no longer needed (kept readable for logs).
const ALLOW_NEGATIVE_STOCK = true; // eslint-disable-line no-unused-vars
const ledgerStatus = require("../services/ledger/ledgerStatus"); // NEW (stock-ledger)
const idempotency = require("../utils/idempotency"); // NEW (stock-ledger)
const draftPosting = require("../services/drafts/draftPosting"); // NEW (transaction drafts)
const voucherRepost = require("../services/voucher/voucherRepost.service"); // NEW (31 Dec 2026): full edit of cancelled vouchers

exports.createSales = async (req, res) => {
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const data = req.body;

    // NEW (stock-ledger): the same form saved twice (double click / retry) -> first result
    const idem = await idempotency.claim(connection, "SALES", data.request_key, req.user.id);
    if (idem.replay) {
      await connection.commit();
      const first = idem.replay.response_json || {};
      return res.status(200).json({
        success: true,
        message: "This sale was already saved",
        sales_id: first.sales_id || idem.replay.reference_id,
        voucher_no: first.voucher_no || null,
        duplicate_submit: true,
      });
    }

    // NEW (transaction drafts): posting a saved draft locks it on this connection (no-op without draft_id)
    const draftCtx = await draftPosting.begin(connection, req, "SALE");
    const voucherEdit = await voucherRepost.begin(connection, req, "SALES"); // NEW (31 Dec 2026): null unless a cancelled voucher is being edited

    data.items = typeof data.items === "string" ? JSON.parse(data.items || "[]") : data.items || [];

    if (!data.sales_ledger_id) {
      throw new Error("Sales ledger is required");
    }
    if (!data.customer_ledger_id) {
      throw new Error("Customer ledger is required");
    }
    // data.extra_ledgers = JSON.parse( data.extra_ledgers || "[]" );
    // NEW (1 Jan 2027): an amount without a ledger is refused (it used to be dropped -> unbalanced voucher)
    require("../utils/extraLedgerCheck").assertExtraLedgers(JSON.parse(data.extra_ledgers || "[]"));
    data.extra_ledgers = JSON.parse(data.extra_ledgers || "[]").filter(
      (ledger) =>
        ledger.ledger_id !== "" &&
        ledger.ledger_id !== null &&
        ledger.ledger_id !== undefined,
    );
    // Additional discount: check and price the lines that use an approved discount
    // (no-op without such lines), before the stock and credit checks
    const adrPlan = await adrSales.prepare(connection, data, {});

    await validateVoucherDate(connection, "SALES", data.sales_date);
    const voucherData = voucherEdit ? voucherEdit.voucherData : await generateVoucherNo("SALES", connection); // CHANGED (29 Dec 2026): locked in this transaction (no duplicate numbers)
    const { voucher_no, voucher_type_id, nextSequence } = voucherData;

    /* STOCK VALIDATION */

    /* STOCK VALIDATION */

    // Add up lines with the same item + godown + batch, so they are checked together
    const requiredStock = new Map();

    for (const item of data.items) {
      const qty = Number(item.billed_qty);

      if (!(qty > 0)) {
        throw new Error(`Invalid quantity for Item ID ${item.stock_item_id}`);
      }

      const key = JSON.stringify([
        String(item.stock_item_id),
        String(item.godown_id),
        item.batch_no || null,
      ]);

      requiredStock.set(key, (requiredStock.get(key) || 0) + qty);
    }

    const stockWarnings = [];

    for (const [key, required] of requiredStock) {
      const [stock_item_id, godown_id, batch_no] = JSON.parse(key);

      const available = Number(
        await salesModel.getAvailableStock(connection, stock_item_id, godown_id, batch_no),
      );

      if (available >= required) continue;

      // CHANGED (stock-ledger): never refused for short stock; the user confirms instead
      stockWarnings.push({
        stock_item_id,
        godown_id,
        batch_no,
        available_qty: available,
        required_qty: required,
        closing_qty: Number((available - required).toFixed(4)),
      });
    }

    if (stockWarnings.length && String(data.confirm_negative_stock) !== "1") {
      const err = new Error("Stock will go negative. Please confirm.");
      err.code = "NEGATIVE_STOCK_CONFIRM";
      err.stockWarnings = stockWarnings;
      throw err;
    }

    // for (const item of data.items) {
    //   const availableStock = await salesModel.getAvailableStock(
    //     connection,
    //     item.stock_item_id,
    //     item.godown_id,
    //     item.batch_no || null,
    //   );

    //   if (Number(availableStock) < Number(item.billed_qty)) {
    //     throw new Error(
    //       `Insufficient stock for Item ID ${item.stock_item_id}. Available: ${availableStock}, Required: ${item.billed_qty}`,
    //     );
    //   }
    // }

    let dispatchDocImage = null;
    let billTImage = null;

    if (req.files?.dispatch_doc_image?.[0]) {
      const uploaded = await uploadFileToMinio(
        req.files.dispatch_doc_image[0],
        "txn_sales",
      );
      dispatchDocImage = uploaded.object_path;
    }

    if (req.files?.bill_t_image?.[0]) {
      const uploaded = await uploadFileToMinio(
        req.files.bill_t_image[0],
        "txn_sales",
      );
      billTImage = uploaded.object_path;
    }

    // NEW (transaction drafts): no new file chosen -> the file saved with the draft
    if (!dispatchDocImage) dispatchDocImage = draftPosting.attachmentPath(draftCtx, "dispatch_doc_image");
    if (!billTImage) billTImage = draftPosting.attachmentPath(draftCtx, "bill_t_image");

    const customerLedger = await purchaseModal.getLedgerById(connection, data.customer_ledger_id,);
    console.log("DEBUG customerLedger:", customerLedger);
    console.log("DEBUG total_amount:", data.total_amount, typeof data.total_amount);

    await salesModel.enforceSalesRules(
      connection,
      customerLedger,
      data.total_amount,
      data.sales_date,
    );

    /* CREATE SALES MASTER */

    const saleId = await (voucherEdit ? voucherEdit.header(salesModel.createSales) : salesModel.createSales)(connection, {
      ...data,
      dispatch_doc_image: dispatchDocImage,
      bill_t_image: billTImage,
      voucher_no,
      created_by: req.user.id,
    });

    /* SALES ITEMS */

    const salesItemIds = []; // same order as data.items (used by Additional Discount)
    for (const item of data.items) {
      const salesItemId = await salesModel.insertSalesItem(
        connection,
        item,
        saleId,
      );
      salesItemIds.push(salesItemId);
      if (item.batch_no) {
        await salesModel.insertSalesBatch(connection, item, salesItemId);
      }
      await salesModel.insertSalesStockTransaction(
        connection,
        item,
        saleId,
        data.sales_date,
        req.user.id,
      );
    }

    // Additional discount: record the use, linked to the posted sales lines
    if (adrPlan.lines.length) await adrSales.consumeDirect(connection, adrPlan, { saleId, voucher_no, salesItemIds }, req.user.id);

    /* CUSTOMER DR */
    if (data.extra_ledgers?.length) {
      for (const ledger of data.extra_ledgers) {
        if (!ledger.ledger_id) {
          continue;
        }
        await salesModel.insertExtraLedger(connection, {
          sale_id: saleId,
          ledger_id: ledger.ledger_id,
          amount: ledger.amount,
          operation: ledger.operation,
          comments: ledger.comments,
        });

        await salesModel.insertLedgerTransaction(connection, {
          transaction_type: "SALES",
          reference_id: saleId,
          voucher_no,
          voucher_type_id,
          transaction_date: data.sales_date,
          ledger_id: ledger.ledger_id,
          entry_type: ledger.operation === "PLUS" ? "Cr" : "Dr",
          amount: ledger.amount,
          remarks: ledger.comments,
          created_by: req.user.id,
        });
      }
    }

    await salesModel.insertLedgerTransaction(connection, {
      transaction_type: "SALES",
      reference_id: saleId,
      voucher_no,
      voucher_type_id,
      transaction_date: data.sales_date,
      ledger_id: data.customer_ledger_id,
      entry_type: "Dr",
      amount: data.total_amount,
      remarks: "Customer Account",
      created_by: req.user.id,
    });

    /* SALES ACCOUNT CR */

    await salesModel.insertLedgerTransaction(connection, {
      transaction_type: "SALES",
      reference_id: saleId,
      voucher_no,
      voucher_type_id,
      transaction_date: data.sales_date,
      ledger_id: data.sales_ledger_id,
      entry_type: "Cr",
      amount: data.subtotal,
      remarks: "Sales Account",
      created_by: req.user.id,
    });

    /* GST LEDGERS */
    const cgstLedger = await purchaseModal.getLedgerByName(connection, "CGST");
    const sgstLedger = await purchaseModal.getLedgerByName(connection, "SGST");
    const igstLedger = await purchaseModal.getLedgerByName(connection, "IGST");

    /*  IGST CR  */
    if (Number(data.igst_total) > 0) {
      await salesModel.insertLedgerTransaction(connection, {
        transaction_type: "SALES",
        reference_id: saleId,
        voucher_no,
        voucher_type_id,
        transaction_date: data.sales_date,
        ledger_id: igstLedger.id,
        entry_type: "Cr",
        amount: data.igst_total,
        remarks: "IGST Output",
        created_by: req.user.id,
      });
    }

    /* CGST CR */
    if (Number(data.cgst_total) > 0) {
      await salesModel.insertLedgerTransaction(connection, {
        transaction_type: "SALES",
        reference_id: saleId,
        voucher_no,
        voucher_type_id,
        transaction_date: data.sales_date,
        ledger_id: cgstLedger.id,
        entry_type: "Cr",
        amount: data.cgst_total,
        remarks: "CGST Output",
        created_by: req.user.id,
      });
    }

    if (Number(data.sgst_total) > 0) {
      await salesModel.insertLedgerTransaction(connection, {
        transaction_type: "SALES",
        reference_id: saleId,
        voucher_no,
        voucher_type_id,
        transaction_date: data.sales_date,
        ledger_id: sgstLedger.id,
        entry_type: "Cr",
        amount: data.sgst_total,
        remarks: "SGST Output",
        created_by: req.user.id,
      });
    }

    // const customerLedger = await purchaseModal.getLedgerById( connection, data.customer_ledger_id );

    if (customerLedger?.maintain_bill_by_bill) {
      const creditDays = Number(customerLedger.default_credit_period || 0);
      //   const dueDate = salesModel.addDays(data.sales_date, creditDays);
      const dueDate = new Date(data.sales_date);
      dueDate.setDate(dueDate.getDate() + creditDays);
      const formattedDueDate = dueDate.toISOString().slice(0, 10);
      await salesModel.insertSalesBillReference(connection, {
        sale_id: saleId,
        ledger_id: data.customer_ledger_id,
        reference_type: data.reference_type || "NEW REF",
        reference_no: data.reference_no || voucher_no,
        reference_amount: data.total_amount,
        bill_amount: data.total_amount,
        pending_amount: data.total_amount,
        due_date: dueDate || data.due_date,
      });
    }

    if (!voucherEdit) await connection.query(
      ` UPDATE voucher_types SET current_sequence = ? WHERE id = ? `,
      [nextSequence, voucher_type_id],
    );

    // NEW (stock-ledger): a non-Active ledger is allowed here, with a warning in the response
    const ledgerWarning = await ledgerStatus.warningFor(connection, data.customer_ledger_id);
    await idempotency.complete(connection, "SALES", idem.key, saleId, { sales_id: saleId, voucher_no });

    // NEW (transaction drafts): draft -> POSTED in this same transaction
    if (voucherEdit) await voucherEdit.finish(connection, saleId); // NEW (31 Dec 2026): cancelled again at once (edit of a cancelled voucher)
    await draftPosting.finish(connection, draftCtx, req, { referenceId: saleId, voucherNo: voucher_no });

    await connection.commit();
    draftPosting.afterCommit(draftCtx); // NEW (transaction drafts)

    return res.status(201).json({
      success: true,
      message: "Sales created successfully",
      sales_id: saleId,
      voucher_no,
      ...(ledgerWarning ? { ledger_status_warning: ledgerWarning } : {}),
      ...(stockWarnings.length ? { stock_warnings: stockWarnings } : {}),
      ...draftPosting.responseInfo(draftCtx), // NEW (transaction drafts)
    });
  } catch (error) {
    await connection.rollback();
    if (draftPosting.sendDraftError(res, error)) return; // NEW (transaction drafts)
    console.log(error);
    return res.status(error.code ? 400 : 500).json({
      success: false,
      message: error.message,
      ...(error.code ? { error_type: error.code } : {}),
      ...(error.overdueBills ? { overdue_bills: error.overdueBills } : {}),
      ...(error.creditLimitInfo ? { credit_limit_info: error.creditLimitInfo } : {}),
      ...(error.stockWarnings ? { stock_warnings: error.stockWarnings } : {}),
    });
  } finally {
    connection.release();
  }
};

exports.getSalesLedgerList = async (req, res) => {
  try {
    const data = await salesModel.getSalesLedgerDropdown();
    res.status(200).json({
      success: true,
      data,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.getSalesInvoice = async (req, res) => {
  try {
    const saleId = req.params.id;
    const invoice = await salesModel.getSalesInvoice(saleId);
    if (!invoice) {
      return res.status(404).json({
        success: false,
        message: "Sales invoice not found",
      });
    }
    return res.status(200).json({
      success: true,
      data: invoice,
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.checkLedgerOverdueStatus = async (req, res) => {
  const connection = await db.getConnection();
  try {
    const { ledgerId } = req.params;
    const salesDate = req.query.sales_date || new Date().toISOString().slice(0, 10);

    if (!ledgerId) {
      return res.status(400).json({ success: false, message: "Ledger ID is required" });
    }

    const overdueBills = await salesModel.checkOverdueBills(connection, ledgerId, salesDate);

    return res.status(200).json({
      success: true,
      has_overdue: overdueBills.length > 0,
      overdue_bills: overdueBills,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  } finally {
    connection.release();
  }
};

const ALLOWED_FILTERS = ["today", "week", "month", "all"];

exports.getMyOrderHistory = async (req, res) => {
  try {
    const employeeId = req.user.id; // from your auth middleware (adjust if different)

    let filter = (req.query.filter || "week").toLowerCase();
    if (!ALLOWED_FILTERS.includes(filter)) filter = "week";

    // NEW — custom From / To date (optional; old apps keep using ?filter=)
    let range = null;
    try {
      range = parseDateRange(req.query);
    } catch (e) {
      if (e instanceof DateRangeError) {
        return res.status(400).json({ success: false, message: e.message, code: e.code });
      }
      throw e;
    }
    if (range) filter = "custom";

    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 20, 1), 100);
    const offset = (page - 1) * limit;

    const [stats, history] = await Promise.all([
      salesModel.getEmployeeOrderStats(employeeId),
      salesModel.getEmployeeOrderHistory(employeeId, filter, limit, offset, range),
    ]);

    return res.json({
      success: true,
      data: {
        stats: {
          orders_this_month: Number(stats.total_orders),
          approved: Number(stats.approved),
          pending: Number(stats.pending),
        },
        filter,
        from_date: range ? range.from : null, // NEW
        to_date: range ? range.to : null, // NEW
        orders: history.rows.map((o) => ({
          id: o.id,
          order_no: o.order_no,
          customer_name: o.customer_name,
          total_amount: Number(o.total_amount),
          order_date: o.created_at,
          status: o.status,
          status_message: o.status_message,
        })),
        pagination: {
          page,
          limit,
          total: history.total,
          total_pages: Math.ceil(history.total / limit),
        },
      },
    });
  } catch (err) {
    console.error("getMyOrderHistory error:", err);
    return res.status(500).json({ success: false, message: "Failed to fetch order history" });
  }
};

exports.getMyOrderItems = async (req, res) => {
  try {
    const employeeId = req.user.id;
    const approvalId = parseInt(req.params.id, 10);

    if (!Number.isInteger(approvalId) || approvalId <= 0) {
      return res.status(400).json({ success: false, message: "Invalid order id" });
    }

    const data = await salesModel.getEmployeeOrderItems(employeeId, approvalId);

    if (!data) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    return res.json({ success: true, data });
  } catch (err) {
    console.error("getMyOrderItems error:", err);
    return res.status(500).json({ success: false, message: "Failed to fetch order products" });
  }
};