const db = require("../config/db");
const journalModel = require("../models/journal.modal");
const generateVoucherNo = require("../utils/generateVoucherNo");
const validateVoucherDate = require("../utils/validateVoucherDate");
const draftPosting = require("../services/drafts/draftPosting"); // NEW (transaction drafts)
const voucherRepost = require("../services/voucher/voucherRepost.service"); // NEW (31 Dec 2026): full edit of cancelled vouchers

exports.getJournalLedgerDropdown = async (req, res) => {
    try {
        const data = await journalModel.getJournalLedgerDropdown();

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

exports.getBillReferences = async (req, res) => {
    try {
        const { ledgerId } = req.params;

        const data = await journalModel.getBillReferences(ledgerId);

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

exports.createJournal = async (req, res) => {
    const connection = await db.getConnection();

    try {
        await connection.beginTransaction();
        // NEW (transaction drafts): posting a saved draft locks it on this connection (no-op without draft_id)
        const draftCtx = await draftPosting.begin(connection, req, "JOURNAL");
        const voucherEdit = await voucherRepost.begin(connection, req, "JOURNAL"); // NEW (31 Dec 2026): null unless a cancelled voucher is being edited

        const data = req.body;

        console.log(data);
        console.log(data.entries);

        if (!data.entries || data.entries.length < 2) {
            throw new Error("Minimum two journal entries required");
        }

        const duplicateLedger = data.entries.some(
            (row, index) =>
                data.entries.findIndex(
                    x =>
                        Number(x.ledger_id) === Number(row.ledger_id) &&
                        x.entry_type === row.entry_type
                ) !== index
        );

        if (duplicateLedger) {
            throw new Error(
                "Duplicate ledger entry found on same Dr/Cr side"
            );
        }

        const totalDebit = data.entries
            .filter((x) => x.entry_type === "Dr")
            .reduce((sum, row) => sum + Number(row.amount), 0);

        const totalCredit = data.entries
            .filter((x) => x.entry_type === "Cr")
            .reduce((sum, row) => sum + Number(row.amount), 0);

        if (Number(totalDebit) !== Number(totalCredit)) {
            throw new Error("Total Debit and Total Credit must be equal");
        }

        await validateVoucherDate(
            connection,
            "JOURNAL",
            data.journal_date
        );

        const voucherData = voucherEdit ? voucherEdit.voucherData : await generateVoucherNo("JOURNAL", connection); // CHANGED (29 Dec 2026): locked in this transaction (no duplicate numbers)

        const { voucher_no, voucher_type_id, nextSequence } = voucherData;

        const journalId = await (voucherEdit ? voucherEdit.header(journalModel.createJournal) : journalModel.createJournal)(connection, {
            voucher_type_id,
            voucher_no,
            journal_date: data.journal_date,
            employee_under_id: data.employee_under_id,
            total_debit: totalDebit,
            total_credit: totalCredit,
            narration: data.narration,
            created_by: req.user.id,
        });

        for (const entry of data.entries) {
            const journalEntryId = await journalModel.insertJournalEntry(
                connection,
                journalId,
                entry
            );

           if (entry.bill_references && entry.bill_references.length > 0) {
    for (const bill of entry.bill_references) {

        // Normalize the old abbreviated value
        const referenceType =
            bill.reference_type === "AGST REF"
                ? "AGAINST REF"
                : bill.reference_type;

        const allowedReferenceTypes = [
            "NEW REF",
            "AGAINST REF",
            "ADVANCE",
            "ON ACCOUNT"
        ];

        if (!allowedReferenceTypes.includes(referenceType)) {
            throw new Error(
                `Invalid journal reference type: ${bill.reference_type}`
            );
        }

        const normalizedBill = {
            ...bill,
            reference_type: referenceType
        };

        await journalModel.insertJournalBillReference(
            connection,
            journalEntryId,
            entry.ledger_id,
            normalizedBill
        );

        if (referenceType === "AGAINST REF") {

            if (bill.source === "PURCHASE") {
                await journalModel.updatePurchaseBillPendingAmount(
                    connection,
                    bill.reference_no,
                    bill.amount
                );
            } else if (bill.source === "SALES") {
                await journalModel.updateSalesBillPendingAmount(
                    connection,
                    bill.reference_no,
                    bill.amount
                );
            }
        }
    }
}

            await journalModel.insertLedgerTransaction(connection, {
                transaction_type: "JOURNAL",
                reference_id: journalId,
                voucher_no,
                voucher_type_id,
                transaction_date: data.journal_date,
                ledger_id: entry.ledger_id,
                entry_type: entry.entry_type,
                amount: Number(entry.amount),
                remarks: entry.remarks || data.narration,
                created_by: req.user.id,
            });
        }

        if (!voucherEdit) await connection.query(
            `
            UPDATE voucher_types
            SET current_sequence = ?
            WHERE id = ?
            `,
            [nextSequence, voucher_type_id]
        );

        // NEW (transaction drafts): draft -> POSTED in this same transaction
        if (voucherEdit) await voucherEdit.finish(connection, journalId); // NEW (31 Dec 2026): cancelled again at once (edit of a cancelled voucher)
        await draftPosting.finish(connection, draftCtx, req, { referenceId: journalId, voucherNo: voucher_no });

        await connection.commit();
        draftPosting.afterCommit(draftCtx); // NEW (transaction drafts)

        return res.status(201).json({
            success: true,
            message: "Journal voucher created successfully",

            journal_id: journalId,
            voucher_no,
            ...draftPosting.responseInfo(draftCtx), // NEW (transaction drafts)
        });
    } catch (error) {
        await connection.rollback();
        if (draftPosting.sendDraftError(res, error)) return; // NEW (transaction drafts)

        console.log("JOURNAL ERROR:", error);

        return res.status(500).json({
            success: false,
            message: error.message,
        });
    } finally {
        connection.release();
    }
};

exports.getJournalVoucher = async (req, res) => {
    try {
        const { id } = req.params;

        const data = await journalModel.getJournalVoucher(id);

        if (!data) {
            return res.status(404).json({
                success: false,
                message: "Journal voucher not found",
            });
        }

        return res.status(200).json({
            success: true,
            data,
        });
    } catch (error) {
        console.error(error);

        return res.status(500).json({
            success: false,
            message: error.message,
        });
    }
};

exports.getJournalInvoice = async (req, res) => {
    try {
        const { id } = req.params;
        const data = await journalModel.getJournalInvoice(id);
        if (!data) {
            return res.status(404).json({
                success: false,
                message: "Journal voucher not found"
            });
        }
        return res.status(200).json({
            success: true,
            data
        });
    } catch (error) {
        console.error(
            "Get Journal Invoice Error:",
            error
        );
        return res.status(500).json({
            success: false,
            message: error.message
        });
    }
};