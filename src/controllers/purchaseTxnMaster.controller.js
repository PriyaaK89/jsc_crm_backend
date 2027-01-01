const db = require("../config/db");
const voucherExtras = require("../services/extraLedgers/voucherExtraLedgers.service"); // NEW (1 Jan 2027, Package 12)
const purchaseModel = require("../models/purchaseTxnMaster.model");
const generateVoucherNo = require("../utils/generateVoucherNo");
const { uploadFileToMinio } = require("../utils/fileUpload");
const validateVoucherDate = require("../utils/validateVoucherDate");
const draftPosting = require("../services/drafts/draftPosting"); // NEW (transaction drafts)
const voucherRepost = require("../services/voucher/voucherRepost.service"); // NEW (31 Dec 2026): full edit of cancelled vouchers

exports.getPurchaseLedgerDropdown = async (req, res) => {
  try {
    const data = await purchaseModel.getPurchaseLedgerDropdown();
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

exports.getSupplierDropdown = async (req, res) => {
  try {
    const data = await purchaseModel.getSupplierDropdown();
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

exports.createPurchase = async (req, res) => {
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    // NEW (transaction drafts): posting a saved draft locks it on this connection (no-op without draft_id)
    const draftCtx = await draftPosting.begin(connection, req, "PURCHASE");
    const voucherEdit = await voucherRepost.begin(connection, req, "PURCHASE"); // NEW (31 Dec 2026): null unless a cancelled voucher is being edited
    const data = {
      ...req.body,
      items: JSON.parse(req.body.items || "[]"),
      extra_ledgers: JSON.parse(req.body.extra_ledgers || "[]"),
      employee_under_id: req.body.employee_under_id === "" ? null : req.body.employee_under_id,
      purchase_ledger_id: req.body.purchase_ledger_id === "" ? null : req.body.purchase_ledger_id,
      supplier_ledger_id: req.body.supplier_ledger_id === "" ? null : req.body.supplier_ledger_id,
    };
    console.log("items =", data.items);
    console.log("first item =", data.items[0]);
    // const data = req.body;
    require("../utils/extraLedgerCheck").assertExtraLedgers(data.extra_ledgers); // NEW (1 Jan 2027): ledger required

    let bill_t_image = null;

    if (req.files?.bill_t_image?.[0]) {
      const uploadedBill = await uploadFileToMinio(
        req.files.bill_t_image[0],
        "txn_purchase"
      );

      bill_t_image = uploadedBill.object_path;
    }

    // Upload Dispatch Document File
    let dispatch_doc_image = null;

    if (req.files?.dispatch_doc_image?.[0]) {
      const uploadedDispatch = await uploadFileToMinio(
        req.files.dispatch_doc_image[0],
        "txn_purchase"
      );

      dispatch_doc_image = uploadedDispatch.object_path;
    }

    // NEW (transaction drafts): no new file chosen -> the file saved with the draft
    if (!bill_t_image) bill_t_image = draftPosting.attachmentPath(draftCtx, "bill_t_image");
    if (!dispatch_doc_image) dispatch_doc_image = draftPosting.attachmentPath(draftCtx, "dispatch_doc_image");

    await validateVoucherDate(connection, "PURCHASE", data.purchase_date);
    // NEW (1 Jan 2027, Package 12): Extra Ledger rows are now posted (before: added to the supplier's credit
    // only). Checked before anything is written: ledger chosen, table present (sql/PX1), total includes them.
    const extraRows = await voucherExtras.prepare(connection, "PURCHASE", data);

    const voucherData = voucherEdit ? voucherEdit.voucherData : await generateVoucherNo("PURCHASE", connection); // CHANGED (29 Dec 2026): locked in this transaction (no duplicate numbers)
    const { voucher_no, voucher_type_id, nextSequence } = voucherData;

    const purchaseId = await (voucherEdit ? voucherEdit.header(purchaseModel.createPurchase) : purchaseModel.createPurchase)(connection, {
      ...data, voucher_no,
      bill_t_image, dispatch_doc_image, created_by: req.user.id,
    });

    // INSERT ITEMS

    for (const item of data.items) {
      // PURCHASE ITEMS
      const purchaseItemId = await purchaseModel.insertPurchaseItem(connection, item, purchaseId,);

      if (item.batch_no) {
        await purchaseModel.insertPurchaseBatch(connection, item, purchaseItemId,);
      }

      // STOCK TRANSACTION

      await purchaseModel.insertStockTransaction(
        connection,
        item,
        purchaseId,
        data.purchase_date,
        req.user.id,
      );
    }

    // PURCHASE ACCOUNT DR

    await purchaseModel.insertLedgerTransaction(connection, {
      transaction_type: "PURCHASE",
      reference_id: purchaseId,
      voucher_no,
      voucher_type_id: voucher_type_id,
      transaction_date: data.purchase_date,
      ledger_id: data.purchase_ledger_id,
      entry_type: "Dr",
      amount: data.subtotal,
      remarks: "Purchase Account",
      created_by: req.user.id,
    });

    // IGST DR
    const cgstLedger = await purchaseModel.getLedgerByName(connection, "CGST",);
    const sgstLedger = await purchaseModel.getLedgerByName(connection, "SGST",);
    const igstLedger = await purchaseModel.getLedgerByName(connection, "IGST",);

    if (data.igst_total > 0) {
      await purchaseModel.insertLedgerTransaction(connection, {
        transaction_type: "PURCHASE",
        reference_id: purchaseId,
        voucher_no,
        voucher_type_id: voucher_type_id,
        transaction_date: data.purchase_date,
        ledger_id: igstLedger.id,
        entry_type: "Dr",
        amount: data.igst_total,
        remarks: "IGST Input",
        created_by: req.user.id,
      });
    }

    // CGST DR
    if (data.cgst_total > 0) {
      await purchaseModel.insertLedgerTransaction(connection, {
        transaction_type: "PURCHASE",
        reference_id: purchaseId,
        voucher_no,
        voucher_type_id: voucher_type_id,
        transaction_date: data.purchase_date,
        ledger_id: cgstLedger.id,
        entry_type: "Dr",
        amount: data.cgst_total,
        remarks: "CGST Input",
        created_by: req.user.id,
      });
    }

    // SGST DR

    if (data.sgst_total > 0) {
      await purchaseModel.insertLedgerTransaction(connection, {
        transaction_type: "PURCHASE",
        reference_id: purchaseId,
        voucher_no,
        voucher_type_id: voucher_type_id,
        transaction_date: data.purchase_date,
        ledger_id: sgstLedger.id,
        entry_type: "Dr",
        amount: data.sgst_total,
        remarks: "SGST Input",
        created_by: req.user.id,
      });
    }

    // EXTRA LEDGERS — NEW (Package 12): PLUS -> ledger Dr, MINUS (Less) -> ledger Cr
    await voucherExtras.save(connection, "PURCHASE", {
      rows: extraRows, voucherId: purchaseId, voucherNo: voucher_no, voucherTypeId: voucher_type_id,
      date: data.purchase_date, createdBy: req.user.id, insertLedgerTransaction: purchaseModel.insertLedgerTransaction,
    });

    await purchaseModel.insertLedgerTransaction(connection, {
      transaction_type: "PURCHASE",
      reference_id: purchaseId,
      voucher_no,
      voucher_type_id: voucher_type_id,
      transaction_date: data.purchase_date,
      ledger_id: data.supplier_ledger_id,
      entry_type: "Cr",
      amount: data.total_amount,
      remarks: "Supplier Account",
      created_by: req.user.id,
    });

    // BILL REFERENCE ENTRY

    const supplierLedger = await purchaseModel.getLedgerById(connection, data.supplier_ledger_id);

    if (supplierLedger?.maintain_bill_by_bill) {
      await purchaseModel.insertPurchaseBillReference(
        connection,
        {
          purchase_id: purchaseId,
          ledger_id: data.supplier_ledger_id,
          reference_type: data.reference_type || "NEW REF",
          reference_no: data.reference_no || data.supplier_invoice_no || voucher_no,
          bill_amount: data.total_amount,
          pending_amount: data.total_amount,
          due_date: data.due_date || null,
        }
      );
    }
    if (!voucherEdit) await connection.query(
      ` UPDATE voucher_types SET current_sequence = ? WHERE id = ? `,
      [nextSequence, voucher_type_id],
    );
    // NEW (transaction drafts): draft -> POSTED in this same transaction
    if (voucherEdit) await voucherEdit.finish(connection, purchaseId); // NEW (31 Dec 2026): cancelled again at once (edit of a cancelled voucher)
    await draftPosting.finish(connection, draftCtx, req, { referenceId: purchaseId, voucherNo: voucher_no });
    await connection.commit();
    draftPosting.afterCommit(draftCtx); // NEW (transaction drafts)

    res.status(201).json({
      success: true,
      message: "Purchase created successfully",
      purchase_id: purchaseId,
      voucher_no,
      ...draftPosting.responseInfo(draftCtx), // NEW (transaction drafts)
    });
  } catch (error) {
    await connection.rollback();
    if (draftPosting.sendDraftError(res, error)) return; // NEW (transaction drafts)
    console.log(error);
    // CHANGED (Package 12): 400 for every extra-ledger check (was only EXTRA_LEDGER_REQUIRED). Previous:
    // res.status(error.code === "EXTRA_LEDGER_REQUIRED" ? 400 : 500).json({ success: false, message: error.message });
    const extraErr = String(error.code || "").startsWith("EXTRA_LEDGER");
    res.status(extraErr ? 400 : 500).json({
      success: false,
      message: error.message,
      ...(extraErr ? { error_type: error.code } : {}),
    });
  } finally {
    connection.release();
  }
};

exports.getPurchaseList = async (req, res) => {
  try {
    const data = await purchaseModel.getPurchaseList();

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

exports.getPurchaseById = async (req, res) => {
  try {
    const data = await purchaseModel.getPurchaseById(req.params.id);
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

exports.getPurchaseInvoice = async (req, res) => {
  try {
    const { id } = req.params;
    const data = await purchaseModel.getPurchaseInvoice(id);
    if (!data) {
      return res.status(404).json({
        success: false,
        message: "Purchase invoice not found"
      });
    }

    return res.status(200).json({
      success: true,
      data
    });

  } catch (error) {
    console.error(error);
    return res.status(500).json({
      success: false,
      message: error.message
    });
  }
};