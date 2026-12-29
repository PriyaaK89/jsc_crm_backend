const reportModel = require("../models/partyTransactionReport.modal");
const db = require("../config/db");
const VoucherCancel = require("./voucher/voucherCancel.controller"); // NEW (Dec 2026)

exports.getBillsDropdown = async (
    req,
    res
) => {

    try {

        const {
            transaction_type,
            ledger_id
        } = req.query;

        if (!transaction_type || !ledger_id) {

            return res.status(400).json({
                success: false,
                message: "transaction_type and ledger_id are required"
            });
        }

        const data =
            await reportModel
                .getBillDropdown(
                    transaction_type,
                    ledger_id
                );

        return res.status(200).json({
            success: true,
            data
        });

    } catch (error) {

        return res.status(500).json({
            success: false,
            message: error.message
        });
    }
};

exports.getPartyTransactionReport =
    async (req, res) => {
        try {
            const {
                transaction_type,
                employee_id,
                ledger_id,
                voucher_no,
                bill_id,
                from_date,
                to_date,
                page,
                limit,
                voucher_status // NEW (Dec 2026): ACTIVE (default) | CANCELLED | ALL
            } = req.query;

            // if (!transaction_type) {
            //     return res.status(400).json({
            //         success: false,
            //         message: "transaction_type is required"
            //     });
            // }

            const pageNum = Math.max(1, parseInt(page, 10) || 1);
            const limitNum = Math.max(1, parseInt(limit, 10) || 20);

            const data =
                await reportModel
                    .getPartyTransactionReport({
                        // transaction_type,
                        transaction_type: String(transaction_type || "ALL").trim().toUpperCase(),
                        employee_id,
                        ledger_id,
                        voucher_no,
                        bill_id,
                        from_date,
                        to_date,
                        page: pageNum,
                        limit: limitNum,
                        voucher_status: ["CANCELLED", "ALL"].includes(String(voucher_status || "").toUpperCase())
                            ? String(voucher_status).toUpperCase() : "ACTIVE"
                    });

            return res.status(200).json({
                success: true,
                data
            });

        } catch (error) {

            return res.status(500).json({
                success: false,
                message: error.message
            });
        }
    };

// CHANGED (Dec 2026): the old "Cancel" button now goes through the Tally-like cancellation service
// (linked-voucher checks, stock and bills handled, history row). The body may now carry a reason.
exports.deleteTransaction = async (req, res) => {
    const { transaction_type, reference_id, reason } = req.body || {};
    return VoucherCancel.runCancel(req, res, {
        type: transaction_type,
        id: reference_id,
        reason: reason && String(reason).trim().length >= 3 ? reason : "Cancelled from the Party Transaction Report",
    });
};

// previous body, kept for reference only (not used)
const deleteTransactionPrevious = async (req, res) => {
    const connection = await db.getConnection();

    try {
        await connection.beginTransaction();

        const {
            transaction_type,
            reference_id
        } = req.body;

        const userId = req.user.id;

        await reportModel.deleteTransaction(
            connection,
            transaction_type,
            reference_id,
            userId
        );

        await connection.commit();

        return res.status(200).json({
            success: true,
            message: "Transaction cancelled successfully"
        });

    } catch (error) {

        await connection.rollback();

        return res.status(500).json({
            success: false,
            message: error.message
        });

    } finally {
        connection.release();
    }
};