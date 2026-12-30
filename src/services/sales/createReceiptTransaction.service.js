const receiptModel = require("../../models/receipt.model");
const paymentModal = require("../../models/payment.model");
const generateVoucherNo = require("../../utils/generateVoucherNo");
const validateVoucherDate = require("../../utils/validateVoucherDate");

exports.executeApprovedReceipt = async (connection, payload, createdBy) => {
  await validateVoucherDate(connection, "RECEIPT", payload.receipt_date);

  const voucherData = await generateVoucherNo("RECEIPT", connection); // CHANGED (29 Dec 2026): locked in this transaction (no duplicate numbers)
  const { voucher_no, voucher_type_id, nextSequence } = voucherData;

  const receiptData = { ...payload, voucher_no, voucher_type_id, created_by: createdBy };
  const receiptId = await receiptModel.createReceipt(connection, receiptData);

  const entries = payload.entries || [];

  for (const entry of entries) {
    const receiptEntryId = await receiptModel.insertReceiptEntry(connection, receiptId, entry);

    await paymentModal.insertLedgerTransaction(connection, {
      transaction_type: "RECEIPT",
      reference_id: receiptId,
      voucher_no: receiptData.voucher_no,
      voucher_type_id: receiptData.voucher_type_id,
      transaction_date: receiptData.receipt_date,
      ledger_id: entry.ledger_id,
      entry_type: "Cr",
      amount: Number(entry.amount),
      remarks: receiptData.narration,
      created_by: createdBy,
    });

    // ── CHANGED: split AGST vs non-AGST, same as the direct receipt controller ──
    const billRefs = Array.isArray(entry.bill_references) ? entry.bill_references : [];

    if (billRefs.length > 0) {
      const agstRefs = billRefs.filter(
        (b) => b.reference_type === "AGST REF" && b.sales_bill_reference_id
      );
      const otherRefs = billRefs.filter((b) => b.reference_type !== "AGST REF");

      // Locks the sales_bill_references rows, re-validates pending amount at
      // approval time (not creation time), and inserts the AGST rows.
      if (agstRefs.length > 0) {
        await receiptModel.allocateReceiptAgainstSelectedBills(connection, {
          receiptId,
          receiptEntryId,
          customerLedgerId: entry.ledger_id,
          billReferences: agstRefs,
        });
      }

      // ON ACCOUNT / ADVANCE rows: save only, no pending-amount deduction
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
    voucher_no: receiptData.voucher_no,
    voucher_type_id: receiptData.voucher_type_id,
    transaction_date: receiptData.receipt_date,
    ledger_id: receiptData.account_ledger_id,
    entry_type: "Dr",
    amount: Number(receiptData.total_amount),
    remarks: receiptData.narration,
    created_by: createdBy,
  });

  await connection.query(
    `UPDATE voucher_types SET current_sequence = ? WHERE id = ?`,
    [nextSequence, voucher_type_id]
  );

  return { receiptId, voucher_no };
};


// exports.executeApprovedReceipt = async (connection, payload, createdBy) => {
//   await validateVoucherDate(connection, "RECEIPT", payload.receipt_date);

//   const voucherData = await generateVoucherNo("RECEIPT");
//   const { voucher_no, voucher_type_id, nextSequence } = voucherData;

//   const receiptData = {
//     ...payload,
//     voucher_no,
//     voucher_type_id,
//     created_by: createdBy,
//   };

//   const receiptId = await receiptModel.createReceipt(connection, receiptData);

//   const entries = payload.entries || [];

//   for (const entry of entries) {
//     const receiptEntryId = await receiptModel.insertReceiptEntry(
//       connection,
//       receiptId,
//       entry,
//     );

//     await paymentModal.insertLedgerTransaction(connection, {
//       transaction_type: "RECEIPT",
//       reference_id: receiptId,
//       voucher_no: receiptData.voucher_no,
//       voucher_type_id: receiptData.voucher_type_id,
//       transaction_date: receiptData.receipt_date,
//       ledger_id: entry.ledger_id,
//       entry_type: "Cr",
//       amount: entry.amount,
//       remarks: receiptData.narration,
//       created_by: createdBy,
//     });

//     if (entry.bill_references && entry.bill_references.length) {
//       for (const bill of entry.bill_references) {
//         await receiptModel.insertReceiptBillReference(
//           connection,
//           receiptId,
//           receiptEntryId,
//           entry.ledger_id,
//           bill,
//         );

//         if (bill.reference_type === "AGST REF" && bill.sales_bill_reference_id) {
//           await receiptModel.updateSalesBillPendingAmount(
//             connection,
//             bill.sales_bill_reference_id,
//             bill.reference_amount,
//           );
//         }
//       }
//     }
//   }

//   await paymentModal.insertLedgerTransaction(connection, {
//     transaction_type: "RECEIPT",
//     reference_id: receiptId,
//     voucher_no: receiptData.voucher_no,
//     voucher_type_id: receiptData.voucher_type_id,
//     transaction_date: receiptData.receipt_date,
//     ledger_id: receiptData.account_ledger_id,
//     entry_type: "Dr",
//     amount: receiptData.total_amount,
//     remarks: receiptData.narration,
//     created_by: createdBy,
//   });

//   await connection.query(
//     `UPDATE voucher_types SET current_sequence = ? WHERE id = ?`,
//     [nextSequence, voucher_type_id],
//   );

//   return { receiptId, voucher_no };
// };