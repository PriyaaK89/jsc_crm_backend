const db = require("../config/db");
const contraModel = require("../models/contra.modal");
const generateVoucherNo = require("../utils/generateVoucherNo");
const validateVoucherDate = require("../utils/validateVoucherDate");
const draftPosting = require("../services/drafts/draftPosting"); // NEW (transaction drafts)
const voucherRepost = require("../services/voucher/voucherRepost.service"); // NEW (31 Dec 2026): full edit of cancelled vouchers

exports.getContraAccountDropdown = async (req, res) => {
  try {
    const data = await contraModel.getContraAccountDropdown();

    return res.status(200).json({
      success: true,
      data,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.createContra = async (req, res) => {
  const connection = await db.getConnection();

  try {
    await connection.beginTransaction();
    // NEW (transaction drafts): posting a saved draft locks it on this connection (no-op without draft_id)
    const draftCtx = await draftPosting.begin(connection, req, "CONTRA");
    const voucherEdit = await voucherRepost.begin(connection, req, "CONTRA"); // NEW (31 Dec 2026): null unless a cancelled voucher is being edited

    const data = req.body;

    await validateVoucherDate(
  connection,
  "CONTRA",
  data.contra_date
);
    const voucherData = voucherEdit ? voucherEdit.voucherData : await generateVoucherNo("CONTRA", connection); // CHANGED (29 Dec 2026): locked in this transaction (no duplicate numbers)

    const {
      voucher_no,
      voucher_type_id,
      nextSequence,
    } = voucherData;

    if (!data.entries || !data.entries.length) {
      throw new Error(
        "At least one contra entry is required"
      );
    }

    // Validate credit/account ledger
    const isAccountValid =
      await contraModel.validateContraLedger(
        connection,
        data.account_ledger_id
      );

    if (!isAccountValid) {
      throw new Error(
        "Invalid account ledger selected"
      );
    }

    let totalAmount = 0;

    for (const entry of data.entries) {
      totalAmount += Number(entry.amount || 0);
    }

    const contraId =
      await (voucherEdit ? voucherEdit.header(contraModel.createContra) : contraModel.createContra)(connection, {
        voucher_type_id,
        voucher_no,
        contra_date: data.contra_date,
        account_ledger_id: data.account_ledger_id,
        employee_under_id:
          data.employee_under_id || null,
        total_amount: totalAmount,
        narration: data.narration || null,
        created_by: req.user.id,
      });

    // -----------------------------
    // DEBIT ENTRIES
    // -----------------------------

    for (const entry of data.entries) {

      const isValid =
        await contraModel.validateContraLedger(
          connection,
          entry.ledger_id
        );

      if (!isValid) {
        throw new Error(
          `Invalid contra ledger selected. Ledger ID ${entry.ledger_id}`
        );
      }

      // Save voucher entry
      await contraModel.insertContraEntry(
        connection,
        contraId,
        {
          ledger_id: entry.ledger_id,
          amount: Number(entry.amount),
          transaction_type:
            entry.transaction_type,
          bank_name:
            entry.bank_name || null,
          entry_type: "Dr",
          remarks:
            entry.remarks || null,
        }
      );

      // Save ledger transaction
      await contraModel.insertLedgerTransaction(
        connection,
        {
          transaction_type: "CONTRA",
          reference_id: contraId,
          voucher_no,
          voucher_type_id,
          transaction_date:
            data.contra_date,

          ledger_id: entry.ledger_id,
          entry_type: "Dr",

          amount: Number(entry.amount),

          remarks:
            "Contra Debit Entry",

          created_by: req.user.id,
        }
      );
    }

    // -----------------------------
    // CREDIT ENTRY
    // -----------------------------

    await contraModel.insertContraEntry(
      connection,
      contraId,
      {
        ledger_id: data.account_ledger_id,
        amount: totalAmount,
        transaction_type:
          data.transaction_type || "CASH",
        bank_name:
          data.bank_name || null,
        entry_type: "Cr",
        remarks:
          "Contra Credit Entry",
      }
    );

    await contraModel.insertLedgerTransaction(
      connection,
      {
        transaction_type: "CONTRA",
        reference_id: contraId,
        voucher_no,
        voucher_type_id,
        transaction_date:
          data.contra_date,

        ledger_id:
          data.account_ledger_id,

        entry_type: "Cr",

        amount: totalAmount,

        remarks:
          "Contra Credit Entry",

        created_by: req.user.id,
      }
    );

    if (!voucherEdit) await connection.query(
      `
      UPDATE voucher_types
      SET current_sequence = ?
      WHERE id = ?
      `,
      [
        nextSequence,
        voucher_type_id,
      ]
    );

    // NEW (transaction drafts): draft -> POSTED in this same transaction
    if (voucherEdit) await voucherEdit.finish(connection, contraId); // NEW (31 Dec 2026): cancelled again at once (edit of a cancelled voucher)
    await draftPosting.finish(connection, draftCtx, req, { referenceId: contraId, voucherNo: voucher_no });

    await connection.commit();
    draftPosting.afterCommit(draftCtx); // NEW (transaction drafts)

    return res.status(201).json({
      success: true,
      message:
        "Contra voucher created successfully",
      contra_id: contraId,
      voucher_no,
      ...draftPosting.responseInfo(draftCtx), // NEW (transaction drafts)
    });

  } catch (error) {

    await connection.rollback();
    if (draftPosting.sendDraftError(res, error)) return; // NEW (transaction drafts)

    console.log(
      "CONTRA ERROR:",
      error
    );

    return res.status(500).json({
      success: false,
      message: error.message,
    });

  } finally {

    connection.release();

  }
};


// exports.createContra = async (req, res) => {
//   const connection = await db.getConnection();
//   try {
//     await connection.beginTransaction();
//     const data = req.body;
//     const voucherData = await generateVoucherNo("CONTRA");
//     const { voucher_no, voucher_type_id, nextSequence } = voucherData;

//     if (!data.entries || !data.entries.length) {
//       throw new Error("At least one contra entry is required");
//     }

//     let totalAmount = 0;

//     for (const entry of data.entries) {
//       totalAmount += Number(entry.amount || 0);
//     }

//     const contraId = await contraModel.createContra(connection, {
//       voucher_type_id,
//       voucher_no,
//       contra_date: data.contra_date,
//       account_ledger_id: data.account_ledger_id,
//       employee_under_id: data.employee_under_id || null,
//       total_amount: totalAmount,
//       narration: data.narration || null,
//       created_by: req.user.id,
//     });

//     // -----------------------------
//     // DR ENTRIES
//     // -----------------------------

//     for (const entry of data.entries) {
//       const isValid = await contraModel.validateContraLedger(
//         connection,
//         entry.ledger_id,
//       );

//       if (!isValid) {
//         throw new Error(
//           `Invalid contra ledger selected. Ledger ID ${entry.ledger_id}`,
//         );
//       }

//       await contraModel.insertContraEntry(connection, contraId, {
//         ...entry,
//         entry_type: "Dr",
//       });

//       await contraModel.insertLedgerTransaction(connection, {
//         transaction_type: "CONTRA",
//         reference_id: contraId,
//         voucher_no,
//         voucher_type_id,
//         transaction_date: data.contra_date,

//         ledger_id: entry.ledger_id,
//         entry_type: "Dr",

//         amount: Number(entry.amount),

//         remarks: "Contra Debit Entry",
//         created_by: req.user.id,
//       });
//     }

//     // -----------------------------
//     // CR ENTRY
//     // -----------------------------

//     await contraModel.insertLedgerTransaction(connection, {
//       transaction_type: "CONTRA",
//       reference_id: contraId,
//       voucher_no,
//       voucher_type_id,
//       transaction_date: data.contra_date,

//       ledger_id: data.account_ledger_id,
//       entry_type: "Cr",

//       amount: totalAmount,

//       remarks: "Contra Credit Entry",
//       created_by: req.user.id,
//     });

//     await connection.query(
//       `
//       UPDATE voucher_types
//       SET current_sequence = ?
//       WHERE id = ?
//       `,
//       [nextSequence, voucher_type_id],
//     );

//     await connection.commit();

//     return res.status(201).json({
//       success: true,
//       message: "Contra voucher created successfully",
//       contra_id: contraId,
//       voucher_no,
//     });
//   } catch (error) {
//     await connection.rollback();

//     console.log("CONTRA ERROR:", error);

//     return res.status(500).json({
//       success: false,
//       message: error.message,
//     });
//   } finally {
//     connection.release();
//   }
// };

exports.getContraVoucher = async (req, res) => {
  try {
    const { id } = req.params;

    const data = await contraModel.getContraVoucher(id);

    if (!data) {
      return res.status(404).json({
        success: false,
        message: "Contra voucher not found",
      });
    }

    return res.status(200).json({
      success: true,
      data,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.getContraInvoice = async (req, res) => {
    try {
        const { id } = req.params;
        const data = await contraModel.getContraInvoice(id);

        if (!data) {
            return res.status(404).json({
                success: false,
                message: "Contra voucher not found"
            });
        }

        return res.status(200).json({
            success: true,
            data
        });

    } catch (error) {
        console.error( "Get Contra Invoice Error:", error );
        return res.status(500).json({
            success: false,
            message: error.message
        });

    }
};
