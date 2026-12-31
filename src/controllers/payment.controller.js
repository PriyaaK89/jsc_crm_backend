const db = require("../config/db");
const paymentModel = require("../models/payment.model");
const generateVoucherNo = require("../utils/generateVoucherNo");
const { uploadFileToMinio } = require("../utils/fileUpload");
const validateVoucherDate = require("../utils/validateVoucherDate");
const draftPosting = require("../services/drafts/draftPosting"); // NEW (transaction drafts)
const voucherRepost = require("../services/voucher/voucherRepost.service"); // NEW (31 Dec 2026): full edit of cancelled vouchers

exports.getPaymentAccountDropdown = async (req, res) => {
  try {
    const data = await paymentModel.getPaymentAccountDropdown();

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

exports.getBillReferences = async (req, res) => {
  try {
    const { ledgerId } = req.params;
    const data = await paymentModel.getBillReferences(ledgerId);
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

exports.createPayment = async (req, res) => {
  const connection = await db.getConnection();

  try {
    await connection.beginTransaction();
    // NEW (transaction drafts): posting a saved draft locks it on this connection (no-op without draft_id)
    const draftCtx = await draftPosting.begin(connection, req, "PAYMENT");
    const voucherEdit = await voucherRepost.begin(connection, req, "PAYMENT"); // NEW (31 Dec 2026): null unless a cancelled voucher is being edited

    const data = {
      ...req.body,
      entries: JSON.parse(req.body.entries || "[]"),
    };

    await validateVoucherDate(connection, "PAYMENT", data.payment_date);

    const voucherData = voucherEdit ? voucherEdit.voucherData : await generateVoucherNo("PAYMENT", connection); // CHANGED (29 Dec 2026): locked in this transaction (no duplicate numbers)
    const { voucher_no, voucher_type_id, nextSequence } = voucherData;

    let attachment = null;
    if (req.file) {
      const uploadedFile = await uploadFileToMinio(req.file, "txn_payments");
      attachment = uploadedFile.object_path;
    }
    // NEW (transaction drafts): no new file chosen -> the file saved with the draft
    if (!attachment) attachment = draftPosting.attachmentPath(draftCtx, "attachment");

    const paymentId = await (voucherEdit ? voucherEdit.header(paymentModel.createPayment) : paymentModel.createPayment)(connection, {
      ...data,
      attachment,
      voucher_type_id,
      voucher_no,
      created_by: req.user.id,
    });

    for (const entry of data.entries) {
      const paymentEntryId = await paymentModel.insertPaymentEntry(
        connection,
        paymentId,
        entry
      );

      const billRefs = Array.isArray(entry.bill_references)
        ? entry.bill_references
        : [];

      
      const invalidAgstRef = billRefs.find(
  (b) => b.reference_type === "AGST REF" && !b.purchase_bill_reference_id
);

if (invalidAgstRef) {
  throw new Error("Please select a bill for AGST REF.");
}

const agstRefs = billRefs.filter(
        (b) => b.reference_type === "AGST REF" && b.purchase_bill_reference_id
      );
      
      const otherRefs = billRefs.filter((b) => b.reference_type !== "AGST REF");

      if (agstRefs.length > 0) {
        await paymentModel.allocatePaymentAgainstSelectedBills(connection, {
          paymentId,
          paymentEntryId,
          supplierLedgerId: entry.ledger_id,
          billReferences: agstRefs,
        });
      }

      for (const bill of otherRefs) {
        await paymentModel.insertBillReference(
          connection,
          paymentId,
          paymentEntryId,
          entry.ledger_id,
          bill
        );
      }

      await paymentModel.insertLedgerTransaction(connection, {
        transaction_type: "PAYMENT",
        reference_id: paymentId,
        voucher_no,
        voucher_type_id,
        transaction_date: data.payment_date,
        ledger_id: entry.ledger_id,
        entry_type: "Dr",
        amount: Number(entry.amount),
        remarks: entry.remarks || "Payment Entry",
        created_by: req.user.id,
      });
    }

    await paymentModel.insertLedgerTransaction(connection, {
      transaction_type: "PAYMENT",
      reference_id: paymentId,
      voucher_no,
      voucher_type_id,
      transaction_date: data.payment_date,
      ledger_id: data.account_ledger_id,
      entry_type: "Cr",
      amount: Number(data.total_amount),
      remarks: data.narration || "Payment Account",
      created_by: req.user.id,
    });

    if (!voucherEdit) await connection.query(
      `UPDATE voucher_types SET current_sequence = ? WHERE id = ?`,
      [nextSequence, voucher_type_id]
    );

    // NEW (transaction drafts): draft -> POSTED in this same transaction
    if (voucherEdit) await voucherEdit.finish(connection, paymentId); // NEW (31 Dec 2026): cancelled again at once (edit of a cancelled voucher)
    await draftPosting.finish(connection, draftCtx, req, { referenceId: paymentId, voucherNo: voucher_no });

    await connection.commit();
    draftPosting.afterCommit(draftCtx); // NEW (transaction drafts)

    return res.status(201).json({
      success: true,
      message: "Payment created successfully",
      payment_id: paymentId,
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

exports.getPaymentVoucher = async (req, res) => {
    try {
        const { id } = req.params;
        const data = await paymentModel.getPaymentVoucher(id);

        if (!data) {
            return res.status(404).json({
                success: false,
                message: "Payment voucher not found" });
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


// exports.createPayment = async (req, res) => {
//   const connection = await db.getConnection();
//   try {
//     await connection.beginTransaction();

//     const data = {  ...req.body,
//       entries: JSON.parse(req.body.entries || "[]"),
//     };

//     let attachment = null;

//     if (req.file) {
//       const uploadedFile = await uploadFileToMinio(req.file, "txn_payments");
//       attachment = uploadedFile.object_path;
//     }
//     await validateVoucherDate( connection, "PAYMENT", data.payment_date );

//     const voucherData = await generateVoucherNo("PAYMENT");
//     const { voucher_no, voucher_type_id, nextSequence } = voucherData;
//     const paymentId = await paymentModel.createPayment(connection, {
//       ...data,
//       attachment,
//       voucher_type_id,
//       voucher_no,
//       created_by: req.user.id,
//     });

//     for (const entry of data.entries) {
//       const paymentEntryId = await paymentModel.insertPaymentEntry( connection, paymentId, entry, );

//       if (entry.bill_references && entry.bill_references.length > 0) {
//         for (const bill of entry.bill_references) {
//           await paymentModel.insertBillReference(
//             connection,
//             paymentId,
//             paymentEntryId,
//             entry.ledger_id,
//             bill,
//           );

//           if ( bill.reference_type === "AGST REF" || bill.reference_type === "AGST REF") {
//             await paymentModel.updatePurchaseBillPendingAmount(
//               connection,
//               bill.reference_no,
//               bill.reference_amount, );
//           }
//         };
//       }

//       await paymentModel.insertLedgerTransaction(connection, {
//         transaction_type: "PAYMENT",
//         reference_id: paymentId,
//         voucher_no,
//         voucher_type_id,
//         transaction_date: data.payment_date,
//         ledger_id: entry.ledger_id,
//         entry_type: "Dr",
//         amount: Number(entry.amount),
//         remarks: "Payment Entry",
//         created_by: req.user.id,
//       });
//     }

//     await paymentModel.insertLedgerTransaction(connection, {
//       transaction_type: "PAYMENT",
//       reference_id: paymentId,
//       voucher_no,
//       voucher_type_id,
//       transaction_date: data.payment_date,
//       ledger_id: data.account_ledger_id,
//       entry_type: "Cr",
//       amount: Number(data.total_amount),
//       remarks: "Payment Account",
//       created_by: req.user.id,
//     });

//     await connection.query(
//       ` UPDATE voucher_types SET current_sequence = ? WHERE id = ? `,
//       [nextSequence, voucher_type_id],
//     );

//     await connection.commit();

//     res.status(201).json({
//       success: true,
//       message: "Payment created successfully",
//       payment_id: paymentId,
//       voucher_no,
//       attachment,
//     });
//   } catch (error) {
//     await connection.rollback();

//     console.log("PAYMENT ERROR:", error);

//     res.status(500).json({
//       success: false,
//       message: error.message,
//     });
//   } finally {
//     connection.release();
//   }
// };
