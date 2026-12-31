const db = require("../config/db");
const receiptModel = require("../models/receipt.model");
const { uploadFileToMinio } = require("../utils/fileUpload");
const paymentModal = require("../models/payment.model");
const generateVoucherNo = require("../utils/generateVoucherNo");
const validateVoucherDate = require("../utils/validateVoucherDate");
const ledgerModel = require("../models/ledger.model");
const receiptNotifications = require("../services/sales/receiptNotifications.service");
const { formatMobileForWhatsapp } = require("../utils/helper");
const { parseDateRange, DateRangeError } = require("../utils/dateRange"); // NEW
const draftPosting = require("../services/drafts/draftPosting"); // NEW (transaction drafts)
const voucherRepost = require("../services/voucher/voucherRepost.service"); // NEW (31 Dec 2026): full edit of cancelled vouchers

exports.createReceipt = async (req, res) => {
  const connection = await db.getConnection();

  try {
    await connection.beginTransaction();
    // NEW (transaction drafts): posting a saved draft locks it on this connection (no-op without draft_id)
    const draftCtx = await draftPosting.begin(connection, req, "RECEIPT");
    const voucherEdit = await voucherRepost.begin(connection, req, "RECEIPT"); // NEW (31 Dec 2026): null unless a cancelled voucher is being edited

    const data = {
      ...req.body,
      entries: JSON.parse(req.body.entries || "[]"),
    };

    await validateVoucherDate(connection, "RECEIPT", data.receipt_date);

    const voucherData = voucherEdit ? voucherEdit.voucherData : await generateVoucherNo("RECEIPT", connection); // CHANGED (29 Dec 2026): locked in this transaction (no duplicate numbers)
    const { voucher_no, voucher_type_id, nextSequence } = voucherData;

    let attachment = null;
    if (req.file) {
      const uploadedFile = await uploadFileToMinio(req.file, "txn_receipt");
      attachment = uploadedFile.object_path;
    }
    // NEW (transaction drafts): no new file chosen -> the file saved with the draft
    if (!attachment) attachment = draftPosting.attachmentPath(draftCtx, "attachment");

    const receiptId = await (voucherEdit ? voucherEdit.header(receiptModel.createReceipt) : receiptModel.createReceipt)(connection, {
      ...data,
      voucher_no,
      voucher_type_id,
      attachment,
      created_by: req.user.id,
    });

    for (const entry of data.entries) {
      const receiptEntryId = await receiptModel.insertReceiptEntry(
        connection,
        receiptId,
        entry
      );

      // 1) Ledger transaction for the receipt entry
      await paymentModal.insertLedgerTransaction(connection, {
        transaction_type: "RECEIPT",
        reference_id: receiptId,
        voucher_no,
        voucher_type_id,
        transaction_date: data.receipt_date,
        ledger_id: entry.ledger_id,
        entry_type: "Cr",
        amount: Number(entry.amount),
        remarks: data.narration,
        created_by: req.user.id,
      });

      const billRefs = Array.isArray(entry.bill_references) ? entry.bill_references : [];

      if (billRefs.length > 0) {
        const agstRefs = billRefs.filter(
          (b) => b.reference_type === "AGST REF" && b.sales_bill_reference_id
        );

        const otherRefs = billRefs.filter(
          (b) => b.reference_type !== "AGST REF"
        );

        // 2) AGST REF: deduct from selected sales bills
        if (agstRefs.length > 0) {
          await receiptModel.allocateReceiptAgainstSelectedBills(connection, {
            receiptId,
            receiptEntryId,
            customerLedgerId: entry.ledger_id,
            billReferences: agstRefs,
          });
        }

        // 3) Non-AGST rows: save only, no deduction from sales pending amount
        for (const bill of otherRefs) {
          await receiptModel.insertReceiptBillReference(
            connection,
            receiptId,
            receiptEntryId,
            entry.ledger_id,
            bill
          );
        }
      }
    }

    await paymentModal.insertLedgerTransaction(connection, {
      transaction_type: "RECEIPT",
      reference_id: receiptId,
      voucher_no,
      voucher_type_id,
      transaction_date: data.receipt_date,
      ledger_id: data.account_ledger_id,
      entry_type: "Dr",
      amount: Number(data.total_amount),
      remarks: data.narration,
      created_by: req.user.id,
    });

    if (!voucherEdit) await connection.query(
      `UPDATE voucher_types SET current_sequence = ? WHERE id = ?`,
      [nextSequence, voucher_type_id]
    );

    // NEW (transaction drafts): draft -> POSTED in this same transaction
    if (voucherEdit) await voucherEdit.finish(connection, receiptId); // NEW (31 Dec 2026): cancelled again at once (edit of a cancelled voucher)
    await draftPosting.finish(connection, draftCtx, req, { referenceId: receiptId, voucherNo: voucher_no });

    await connection.commit();
    draftPosting.afterCommit(draftCtx); // NEW (transaction drafts)

    return res.status(201).json({
      success: true,
      message: "Receipt created successfully",
      receipt_id: receiptId,
      voucher_no,
      ...draftPosting.responseInfo(draftCtx), // NEW (transaction drafts)
    });
  } catch (error) {
    await connection.rollback();
    if (draftPosting.sendDraftError(res, error)) return; // NEW (transaction drafts)
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  } finally {
    connection.release();
  }
};

exports.getPendingBills = async (req, res) => {
  try {
    const { ledgerId } = req.params;
    const data = await receiptModel.getPendingBills(ledgerId);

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

exports.getReceiptInvoice = async (req, res) => {
  try {
    const { id } = req.params;

    const receipt = await receiptModel.getReceiptInvoice(id);

    if (!receipt) {
      return res.status(404).json({
        success: false,
        message: "Receipt not found",
      });
    }

    return res.status(200).json({
      success: true,
      data: receipt,
    });
  } catch (error) {
    console.error("Get Receipt Invoice Error:", error);

    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.sendReceiptWhatsapp = async (req, res) => {
  try {
    const { id } = req.params;

    const data = await receiptModel.getReceiptInvoice(id);
    if (!data) {
      return res.status(404).json({ success: false, message: "Receipt not found" });
    }

    const { receipt, entries } = data;
    const results = [];

    for (const entry of entries) {
      const rawPhone = await ledgerModel.getLedgerContactById(entry.ledger_id);
      const phone = formatMobileForWhatsapp(rawPhone);

      if (!phone) {
        results.push({ ledger_id: entry.ledger_id, sent: false, reason: "No contact number" });
        continue;
      }

      try {
        const response = await receiptNotifications.sendPaymentConfirmationNotification({
          phone,
          recipientName: entry.ledger_name || "Customer",
          receiptNo: receipt.voucher_no,
          amount: entry.amount,
          paymentDate: receipt.receipt_date,
        });

        results.push({
          ledger_id: entry.ledger_id,
          sent: true,
          messageId: response.messages?.[0]?.id,
        });
      } catch (err) {
        console.error("[WhatsApp] payment_confirmation failed:", err.response?.data || err.message);
        results.push({ ledger_id: entry.ledger_id, sent: false, reason: err.message });
      }
    }

    const anySent = results.some((r) => r.sent);
    const allSent = results.every((r) => r.sent);

    return res.status(allSent ? 200 : anySent ? 207 : 400).json({
      success: allSent,
      partial: anySent && !allSent,
      message: allSent
        ? "WhatsApp notification sent"
        : anySent
        ? "Some WhatsApp notifications could not be sent"
        : "WhatsApp notification could not be sent",
      data: results,
    });
  } catch (err) {
    console.error("[WhatsApp] sendReceiptWhatsapp error:", err.message);
    return res.status(500).json({ success: false, message: err.message });
  }
};

const ALLOWED_RECEIPT_FILTERS = ["today", "week", "month", "all"];

exports.getMyReceiptHistory = async (req, res) => {
  try {
    const employeeId = req.user.id;

    let filter = (req.query.filter || "week").toLowerCase();
    if (!ALLOWED_RECEIPT_FILTERS.includes(filter)) filter = "week";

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
      receiptModel.getEmployeeReceiptStats(employeeId),
      receiptModel.getEmployeeReceiptHistory(employeeId, filter, limit, offset, range),
    ]);

    return res.json({
      success: true,
      data: {
        stats: {
          receipts_this_month: Number(stats.total_receipts),
          amount_this_month: Number(stats.total_amount),
          today_amount: Number(stats.today_amount),
        },
        filter,
        from_date: range ? range.from : null, // NEW
        to_date: range ? range.to : null, // NEW
        receipts: history.rows,
        pagination: {
          page,
          limit,
          total: history.total,
          total_pages: Math.ceil(history.total / limit),
        },
      },
    });
  } catch (err) {
    console.error("getMyReceiptHistory error:", err);
    return res
      .status(500)
      .json({ success: false, message: "Failed to fetch receipt history" });
  }
};

// exports.sendReceiptWhatsapp = async (req, res) => {
//   try {
//     const { id } = req.params;

//     const data = await receiptModel.getReceiptInvoice(id);
//     if (!data) {
//       return res.status(404).json({ success: false, message: "Receipt not found" });
//     }

//     const { receipt, entries } = data;
//     const results = [];

//     for (const entry of entries) {
//       const rawPhone = await ledgerModel.getLedgerContactById(entry.ledger_id);
//       const phone = formatMobileForWhatsapp(rawPhone);

//       if (!phone) {
//         results.push({ ledger_id: entry.ledger_id, sent: false, reason: "No contact number" });
//         continue;
//       }

//       try {
//         const response = await receiptNotifications.sendPaymentConfirmationNotification({
//           phone,
//           recipientName: entry.ledger_name || "Customer",
//           receiptNo: receipt.voucher_no,
//           amount: entry.amount,
//           paymentDate: receipt.receipt_date,
//         });

//         results.push({
//           ledger_id: entry.ledger_id,
//           sent: true,
//           messageId: response.messages?.[0]?.id,
//         });
//       } catch (err) {
//         console.error("[WhatsApp] payment_confirmation failed:", err.response?.data || err.message);
//         results.push({ ledger_id: entry.ledger_id, sent: false, reason: err.message });
//       }
//     }

//     return res.status(200).json({
//       success: true,
//       message: "WhatsApp notification processed",
//       data: results,
//     });
//   } catch (err) {
//     console.error("[WhatsApp] sendReceiptWhatsapp error:", err.message);
//     return res.status(500).json({ success: false, message: err.message });
//   }
// };

// exports.createReceipt = async (req, res) => {
//   const connection = await db.getConnection();

//   try {
//     await connection.beginTransaction();
//     const { receipt_date } = req.body;
//     await validateVoucherDate( connection, "RECEIPT", receipt_date );

//     const voucherData = await generateVoucherNo("RECEIPT");

//     const { voucher_no, voucher_type_id, nextSequence } = voucherData;

//     let receiptData = {
//       ...req.body,
//       voucher_no,
//       voucher_type_id,
//       entries: JSON.parse(req.body.entries || "[]"),
//     };

//     let attachment = null;

//     if (req.file) {
//       const uploadedFile = await uploadFileToMinio(req.file, "txn_receipt");
//       attachment = uploadedFile.object_path;
//     }

//     receiptData.attachment = attachment;

//     const { entries } = receiptData;
//     const receiptId = await receiptModel.createReceipt(connection, receiptData);

//     for (const entry of entries) {
//       const receiptEntryId = await receiptModel.insertReceiptEntry( connection, receiptId, entry, );

//       /*  Customer Ledger Cr */

//       await paymentModal.insertLedgerTransaction(connection, {
//         transaction_type: "RECEIPT",
//         reference_id: receiptId,
//         voucher_no: receiptData.voucher_no,
//         voucher_type_id: receiptData.voucher_type_id,
//         transaction_date: receiptData.receipt_date,
//         ledger_id: entry.ledger_id,
//         entry_type: "Cr",
//         amount: entry.amount,
//         remarks: receiptData.narration,
//         created_by: receiptData.created_by,
//       });

//       if (entry.bill_references && entry.bill_references.length) {
//         for (const bill of entry.bill_references) {
//           await receiptModel.insertReceiptBillReference(
//             connection,
//             receiptId,
//             receiptEntryId,
//             entry.ledger_id,
//             bill,
//           );

//           if ( bill.reference_type === "AGST REF" && bill.sales_bill_reference_id ) {
//             await receiptModel.updateSalesBillPendingAmount(
//               connection,
//               bill.sales_bill_reference_id,
//               bill.reference_amount,
//             );
//           }
//         }
//       }
//     }

//     await paymentModal.insertLedgerTransaction(connection, {
//       transaction_type: "RECEIPT",
//       reference_id: receiptId,
//       voucher_no: receiptData.voucher_no,
//       voucher_type_id: receiptData.voucher_type_id,
//       transaction_date: receiptData.receipt_date,
//       ledger_id: receiptData.account_ledger_id,
//       entry_type: "Dr",
//       amount: receiptData.total_amount,
//       remarks: receiptData.narration,
//       created_by: receiptData.created_by,
//     });
//     await connection.query(
//   ` UPDATE voucher_types SET current_sequence = ? WHERE id = ? `,
//   [nextSequence, voucher_type_id]
// );
//     await connection.commit();
//     res.status(201).json({
//       success: true,
//       message: "Receipt created successfully",
//     });
//   } 
//   catch (error) {
//   console.log("FULL ERROR =>", error);
//   console.log(error.stack);

//   await connection.rollback();

//   res.status(500).json({
//     success: false,
//     message: error.message,
//   });
// } finally {
//     connection.release();
//   }
// };
