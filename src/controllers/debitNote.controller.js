const db = require("../config/db");
const debitNoteModel = require("../models/debitNote.model");
const purchaseModel = require("../models/purchaseTxnMaster.model");
const generateVoucherNo = require("../utils/generateVoucherNo");
const creditNoteModal = require("../models/creditNote.model");
const { uploadFileToMinio } = require("../utils/fileUpload");
const validateVoucherDate = require("../utils/validateVoucherDate");
const draftPosting = require("../services/drafts/draftPosting"); // NEW (transaction drafts)
const voucherRepost = require("../services/voucher/voucherRepost.service"); // NEW (31 Dec 2026): full edit of cancelled vouchers
const voucherExtras = require("../services/extraLedgers/voucherExtraLedgers.service"); // NEW (1 Jan 2027, Package 12): Extra Ledger rows

exports.createDebitNote = async (req, res) => {
  const connection = await db.getConnection();

  try {
    await connection.beginTransaction();
    // NEW (transaction drafts): posting a saved draft locks it on this connection (no-op without draft_id)
    const draftCtx = await draftPosting.begin(connection, req, "DEBIT_NOTE");
    const voucherEdit = await voucherRepost.begin(connection, req, "DEBIT_NOTE"); // NEW (31 Dec 2026): null unless a cancelled voucher is being edited
    const data = req.body;
    data.assign_employee_id =
  data.assign_employee_id || null;

data.employee_under_id =
  data.employee_under_id || null;

    if (typeof data.items === "string") {
      data.items = JSON.parse(data.items);
    }

    let bill_t_image = null;

    if (req.files?.bill_t_image?.[0]) {
      const uploadedBill = await uploadFileToMinio(
        req.files.bill_t_image[0],
        "txn_debitNote"
      );

      bill_t_image = uploadedBill.object_path;
    }

    // Upload Dispatch Document File
    let dispatch_doc_image = null;

    if (req.files?.dispatch_doc_image?.[0]) {
      const uploadedDispatch = await uploadFileToMinio(
        req.files.dispatch_doc_image[0],
        "txn_debitNote"
      );

      dispatch_doc_image = uploadedDispatch.object_path;
    }

    // NEW (transaction drafts): no new file chosen -> the file saved with the draft
    if (!bill_t_image) bill_t_image = draftPosting.attachmentPath(draftCtx, "bill_t_image");
    if (!dispatch_doc_image) dispatch_doc_image = draftPosting.attachmentPath(draftCtx, "dispatch_doc_image");
    await validateVoucherDate(
  connection,
  "DEBIT_NOTE",
  data.debit_note_date
);

    // NEW (Package 12): Extra Ledger rows — checked before anything is written (ledger chosen, total includes them)
    const extraRows = await voucherExtras.prepare(connection, "DEBIT_NOTE", data);

    const voucherData = voucherEdit ? voucherEdit.voucherData : await generateVoucherNo("DEBIT_NOTE", connection); // CHANGED (29 Dec 2026): locked in this transaction (no duplicate numbers)
    const { voucher_no, voucher_type_id, nextSequence } = voucherData;
    for (const item of data.items) {
      const purchasedQty = await debitNoteModel.getPurchasedQtyByInvoice(
        connection,
        data.original_purchase_id,
        item.stock_item_id,
        item.godown_id,
        item.batch_no || null,
      );

      const alreadyReturnedQty = await debitNoteModel.getReturnedQtyByInvoice(
        connection,
        data.original_purchase_id,
        item.stock_item_id,
        item.godown_id,
        item.batch_no || null,
      );

      const availableToReturn = purchasedQty - alreadyReturnedQty;

      if (Number(item.return_qty) > Number(availableToReturn)) {
        throw new Error(
          `Return Qty exceeds purchased qty for Item ID ${item.stock_item_id}.
           Purchased Qty: ${purchasedQty},
           Already Returned: ${alreadyReturnedQty},
           Available To Return: ${availableToReturn},
           Trying To Return: ${item.return_qty}`,
        );
      }

      const currentStock = await creditNoteModal.getAvailableStock(
        connection,
        item.stock_item_id,
        item.godown_id,
        item.batch_no || null,
      );

      if (Number(item.return_qty) > Number(currentStock)) {
        throw new Error(
          `Insufficient stock for Item ID ${item.stock_item_id}.
       Current Stock: ${currentStock}
       Trying To Return: ${item.return_qty}`,
        );
      }
    }

    /*
    =================================
    CREATE DEBIT NOTE
    =================================
    */

    const debitNoteId = await (voucherEdit ? voucherEdit.header(debitNoteModel.createDebitNote) : debitNoteModel.createDebitNote)(connection, {
      ...data,
      voucher_no,
      assign_employee_id: data.assign_employee_id || null,
  employee_under_id: data.employee_under_id || null,
      bill_t_image,
      dispatch_doc_image,
      voucher_type_id,
      created_by: req.user.id,
    });

    for (const item of data.items) {
      await debitNoteModel.insertDebitNoteItem(connection, item, debitNoteId);

      await debitNoteModel.insertDebitNoteStockTransaction(
        connection,
        item,
        debitNoteId,
        data.debit_note_date,
        req.user.id,
      );
    }

    await debitNoteModel.insertLedgerTransaction(connection, {
      transaction_type: "DEBIT_NOTE",
      reference_id: debitNoteId,
      voucher_no,
      voucher_type_id,
      transaction_date: data.debit_note_date,
      ledger_id: data.supplier_ledger_id,
      entry_type: "Dr",
      amount: data.total_amount,
      remarks: "Supplier Account",
      created_by: req.user.id,
    });

    /* EXTRA LEDGERS — NEW (Package 12): PLUS -> ledger Cr, MINUS (Less) -> ledger Dr (a debit note reverses a purchase) */
    await voucherExtras.save(connection, "DEBIT_NOTE", {
      rows: extraRows, voucherId: debitNoteId, voucherNo: voucher_no, voucherTypeId: voucher_type_id,
      date: data.debit_note_date, createdBy: req.user.id, insertLedgerTransaction: debitNoteModel.insertLedgerTransaction,
    });

    /*
    =================================
    PURCHASE RETURN CR
    =================================
    */

    await debitNoteModel.insertLedgerTransaction(connection, {
      transaction_type: "DEBIT_NOTE",
      reference_id: debitNoteId,
      voucher_no,
      voucher_type_id,
      transaction_date: data.debit_note_date,
      ledger_id: data.purchase_return_ledger_id,
      entry_type: "Cr",
      amount: data.subtotal,
      remarks: "Purchase Return",
      created_by: req.user.id,
    });

    /*
    =================================
    GST LEDGERS
    =================================
    */

    const cgstLedger = await purchaseModel.getLedgerByName(connection, "CGST");
    const sgstLedger = await purchaseModel.getLedgerByName(connection, "SGST");
    const igstLedger = await purchaseModel.getLedgerByName(connection, "IGST");

    /*
    =================================
    IGST CR
    =================================
    */

    if (Number(data.igst_total) > 0 && igstLedger) {
      await debitNoteModel.insertLedgerTransaction(connection, {
        transaction_type: "DEBIT_NOTE",
        reference_id: debitNoteId,
        voucher_no,
        voucher_type_id,
        transaction_date: data.debit_note_date,
        ledger_id: igstLedger.id,
        entry_type: "Cr",
        amount: data.igst_total,
        remarks: "IGST Reversal",
        created_by: req.user.id,
      });
    }

    /*
    =================================
    CGST CR
    =================================
    */

    if (Number(data.cgst_total) > 0 && cgstLedger) {
      await debitNoteModel.insertLedgerTransaction(connection, {
        transaction_type: "DEBIT_NOTE",
        reference_id: debitNoteId,
        voucher_no,
        voucher_type_id,
        transaction_date: data.debit_note_date,
        ledger_id: cgstLedger.id,
        entry_type: "Cr",
        amount: data.cgst_total,
        remarks: "CGST Reversal",
        created_by: req.user.id,
      });
    }

    /*
    =================================
    SGST CR
    =================================
    */

    if (Number(data.sgst_total) > 0 && sgstLedger) {
      await debitNoteModel.insertLedgerTransaction(connection, {
        transaction_type: "DEBIT_NOTE",
        reference_id: debitNoteId,
        voucher_no,
        voucher_type_id,
        transaction_date: data.debit_note_date,
        ledger_id: sgstLedger.id,
        entry_type: "Cr",
        amount: data.sgst_total,
        remarks: "SGST Reversal",
        created_by: req.user.id,
      });
    }

    /*
    =================================
    BILL REFERENCES
    =================================
    */

    const billRefs = await debitNoteModel.getPurchaseBillReferencesByPurchaseId(
      connection,
      data.original_purchase_id,
    );

    let remainingAmount = Number(data.total_amount);

    for (const bill of billRefs) {
      if (remainingAmount <= 0) break;

      const adjustAmount = Math.min(
        remainingAmount,
        Number(bill.pending_amount),
      );

      await debitNoteModel.insertDebitNoteBillReference(connection, {
        debit_note_id: debitNoteId,
        supplier_ledger_id: data.supplier_ledger_id,
        purchase_bill_reference_id: bill.id,
        amount: adjustAmount,
      });

      await debitNoteModel.updatePurchaseBillReference(
        connection,
        bill.id,
        adjustAmount,
      );

      remainingAmount -= adjustAmount;
    }

    /*
    =================================
    UPDATE VOUCHER SEQUENCE
    =================================
    */

    if (!voucherEdit) await connection.query(
      `
      UPDATE voucher_types
      SET current_sequence = ?
      WHERE id = ?
      `,
      [nextSequence, voucher_type_id],
    );

    // NEW (transaction drafts): draft -> POSTED in this same transaction
    if (voucherEdit) await voucherEdit.finish(connection, debitNoteId); // NEW (31 Dec 2026): cancelled again at once (edit of a cancelled voucher)
    await draftPosting.finish(connection, draftCtx, req, { referenceId: debitNoteId, voucherNo: voucher_no });

    await connection.commit();
    draftPosting.afterCommit(draftCtx); // NEW (transaction drafts)

    return res.status(201).json({
      success: true,
      message: "Debit Note created successfully",
      debit_note_id: debitNoteId,
      voucher_no,
      ...draftPosting.responseInfo(draftCtx), // NEW (transaction drafts)
    });
  } catch (error) {
    await connection.rollback();
    if (draftPosting.sendDraftError(res, error)) return; // NEW (transaction drafts)

    console.log("DEBIT NOTE ERROR =>", error);

    // CHANGED (Package 12): a refused extra ledger row answers 400 with its reason (was always 500)
    const extraErr = String(error.code || "").startsWith("EXTRA_LEDGER");
    return res.status(extraErr ? 400 : 500).json({
      success: false,
      message: error.message,
      ...(extraErr ? { error_type: error.code } : {}),
    });
  } finally {
    connection.release();
  }
};

exports.getPurchasesBySupplier = async (req, res) => {
  try {
    const { supplier_ledger_id } = req.query;

    if (!supplier_ledger_id) {
      return res.status(400).json({
        success: false,
        message: "supplier_ledger_id is required",
      });
    }

    const purchases =
      await debitNoteModel.getPurchasesBySupplier(supplier_ledger_id);

    return res.status(200).json({
      success: true,
      data: purchases,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.getPurchaseItemsById = async (req, res) => {
  const connection = await db.getConnection();
  try {
    const { purchaseId } = req.params;

    const data = await debitNoteModel.getPurchaseItemsById(
      connection,
      purchaseId,
    );

    return res.status(200).json({
      success: true,
      data,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  } finally {
    connection.release();
  }
};

exports.getDebitNoteInvoice = async (req, res) => {
  try {
    const { id } = req.params;
    const debitNote = await debitNoteModel.getDebitNoteInvoice(id);

    if (!debitNote) {
      return res.status(404).json({
        success: false,
        message: "Debit Note not found",
      });
    }

    return res.status(200).json({
      success: true,
      data: debitNote,
    });
  } catch (error) {
    console.error("Get Debit Note Invoice Error:", error);
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};