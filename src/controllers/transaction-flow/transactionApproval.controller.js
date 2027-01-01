const db = require("../../config/db");
const transactionApprovalModel = require("../../models/transaction-flow/transactionApproval.model");
const transactionApprovalConfigModel = require("../../models/transaction-flow/transactionApprovalConfig.model");
const { uploadFileToMinio } = require("../../utils/fileUpload");
const { getPresignedUrl } = require("../../utils/fileUpload");
const salesModel = require("../../models/sales.model");
const purchaseModal = require("../../models/purchaseTxnMaster.model");
const adrSales = require("../../services/additional-discount/adrSalesIntegration");
// NEW — record every sales order / collection under the employee who actually did it
const { applySalesPerformer, applyReceiptPerformer } = require("../../utils/activityOwner");
const ledgerStatus = require("../../services/ledger/ledgerStatus"); // NEW (stock-ledger)

const addPresignedUrls = async (payload) => {
  if (!payload) { return payload; }

  if (payload.orderBillImage) { payload.orderBillImageUrl = await getPresignedUrl(payload.orderBillImage); }
  if (payload.dispatch_doc_image) { payload.dispatchDocImageUrl = await getPresignedUrl( payload.dispatch_doc_image,); }
  if (payload.bill_t_image) { payload.billTImageUrl = await getPresignedUrl(payload.bill_t_image);}
  if (payload.attachment) { payload.attachmentUrl = await getPresignedUrl(payload.attachment);}

  return payload;
};

exports.createSalesApprovalRequest = async (req, res) => {
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    let data; // was an undeclared (global) variable shared by concurrent requests
    // const data = req.body;
    //  let data;
    // try {
    //   data = JSON.parse(req.body.payload_json);
    // } catch (e) {
    //   throw new Error("Invalid payload_json");
    // }
      if (req.body.payload_json) {
      // Web client: everything wrapped in one JSON string
      try {
        data = JSON.parse(req.body.payload_json);
      } catch (e) {
        throw new Error("Invalid payload_json");
      }
      if (typeof data.items === "string") {
        data.items = JSON.parse(data.items);
      }
    } else {
      // Mobile client: individual fields, each JSON-encoded
      data = {};
      for (const key of Object.keys(req.body)) {
        try {
          data[key] = JSON.parse(req.body[key]);
        } catch (e) {
          data[key] = req.body[key]; // fallback for plain strings
        }
      }
    }
     data.sales_date = data.sales_date || new Date().toISOString().split("T")[0];
     console.log("RECEIVED sales_date from client:", data.sales_date)

    const employeeId = req.user.id;
    console.log("customer_ledger_id raw:", JSON.stringify(data.customer_ledger_id), typeof data.customer_ledger_id);
console.log("full req.body keys:", Object.keys(data));
    const config = await transactionApprovalConfigModel.getApprovalConfigByEmployee( employeeId, );

    if (!config) { throw new Error("Approval configuration not found"); }
    if (!config.junior_accountant_id) { throw new Error("Junior Accountant not assigned"); }

if (!data.customer_ledger_id) {
  throw new Error("Customer ledger is required");
}
// console.log("customer_ledger_id raw:", JSON.stringify(data.customer_ledger_id), typeof data.customer_ledger_id);

const customerLedger = await purchaseModal.getLedgerById(
  connection,
  data.customer_ledger_id,
);

if (!customerLedger) {
  throw new Error("Customer ledger not found");
}

// NEW (stock-ledger): new Sale Orders only for Active ledgers (Deactivated / Defaulter refused)
await ledgerStatus.assertActiveForSaleOrder(connection, data.customer_ledger_id);

// NEW: the order is recorded under the employee who raised it (never automatically the ledger's
// primary employee); an office entry keeps the employee chosen in the form
await applySalesPerformer(connection, data, employeeId);

// Additional discount: check and price the lines that use an approved discount (no-op
// without such lines), before the credit check so it sees the discounted total
const adrPlan = await adrSales.prepare(connection, data, {});

await salesModel.enforceSalesRules(
  connection,
  customerLedger,
  data.total_amount,
  data.sales_date,
);

let orderBillImage = null;

    if (req.files?.orderBillImage?.[0]) {
      const uploaded = await uploadFileToMinio(req.files.orderBillImage[0], "txn_sales", );
      orderBillImage = uploaded.object_path;
    }
    const [userRows] = await connection.query( `SELECT name FROM users WHERE id = ?`, [employeeId],);

    const employeeName = userRows[0]?.name || "Employee";
    data.orderBillImage = orderBillImage;

    const approvalId = await transactionApprovalModel.createApprovalRequest( connection,
      {
        transaction_type: "SALES",
        created_by: employeeId,
        junior_accountant_id: config.junior_accountant_id,
        dispatcher_id: config.dispatcher_id,
        senior_accountant_id: config.senior_accountant_id,
        current_approver_id: config.junior_accountant_id,
        approval_level: "JUNIOR",

        payload_json: data,
        current_status_message: `Pending at Junior Accountant ${config.junior_accountant_name}.`,
      },
    );

    // Additional discount: hold the quantity for this order until it is posted or rejected
    if (adrPlan.lines.length) await adrSales.reserve(connection, approvalId, adrPlan, employeeId);

    /* HISTORY */

    await transactionApprovalModel.createHistory(connection, {
      approval_id: approvalId,
      action: "CREATED",
      action_by: employeeId,
      action_level: "EMPLOYEE",
      remarks: "Sales order submitted",
    });

    /* JUNIOR NOTIFICATION */
    await transactionApprovalModel.createNotification(connection, {
      user_id: config.junior_accountant_id,
      approval_id: approvalId,
      module_type: "SALES",
      notification_category: "APPROVAL",
      title: "New Sales Order",
      message: `Sales request generated by ${employeeName}.`,
      generated_by_id: employeeId,
      generated_by_name: employeeName,
    });

    /* EMPLOYEE ALERT */
    await transactionApprovalModel.createNotification(connection, {
      user_id: employeeId,
      approval_id: approvalId,
      module_type: "SALES",
      notification_category: "STATUS",
      title: "Sales Order Status",
      message: `Your sales order is pending for approval by ${config.junior_accountant_name}.`,
      generated_by_id: employeeId,
      generated_by_name: employeeName,
    });

    await connection.commit();

    return res.status(201).json({
      success: true,
      message: "Sales order submitted for approval",
      approval_id: approvalId,
      generated_by_id: employeeId,
      generated_by_name: employeeName,
    });
  }  catch (error) {
  await connection.rollback();
  // NEW (stock-ledger): ledger not Active -> 422, error_type LEDGER_NOT_ACTIVE
  if (error instanceof ledgerStatus.LedgerStatusError) {
    return res.status(error.status).json({
      success: false,
      message: error.message,
      error_type: error.code,
      ...(error.ledgerStatus ? { ledger_status: error.ledgerStatus.ledger_status } : {}),
    });
  }
  return res.status(error.code ? 400 : 500).json({
    success: false,
    message: error.message,
    ...(error.code ? { error_type: error.code } : {}),
    ...(error.overdueBills ? { overdue_bills: error.overdueBills } : {}),
    ...(error.creditLimitInfo ? { credit_limit_info: error.creditLimitInfo } : {}),
  });
} finally {
  connection.release();
}
};

exports.getPendingApprovals = async (req, res) => {
  try {
    const userId = req.user.id;
    const approvals =
      await transactionApprovalModel.getPendingApprovals(userId);

    return res.status(200).json({
      success: true,
      totalRecords: approvals.length,
      data: approvals,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.getNotifications = async (req, res) => {
  try {
    const userId = req.user.id;
    const { module_type, notification_category } = req.query;

    const notifications = await transactionApprovalModel.getNotifications(
      userId,
      module_type || null,
      notification_category || null,
    );

    // Generate presigned URL for notification attachments
    const notificationsWithPresignedUrls = await Promise.all(
      notifications.map(async (notification) => {
        let attachment_url = null;

        if (notification.attachment) {
          try {
            attachment_url = await getPresignedUrl(
              notification.attachment,
              60 * 60, // URL valid for 1 hour
            );
          } catch (error) {
            console.error(
              `Failed to generate presigned URL for notification ${notification.id}:`,
              error.message,
            );
          }
        }

        return {
          ...notification,
          attachment_url,
        };
      }),
    );

    return res.status(200).json({
      success: true,
      totalRecords: notificationsWithPresignedUrls.length,
      data: notificationsWithPresignedUrls,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.getNotificationCounts = async (req, res) => {
  try {
    const userId = req.user.id;
    const counts = await transactionApprovalModel.getNotificationCounts(userId);

    return res.status(200).json({
      success: true,
      data: counts,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.getApprovalById = async (req, res) => {
  try {
    const approvalId = req.params.approvalId;

    const approval = await transactionApprovalModel.getApprovalById(approvalId);

    if (!approval) {
      return res.status(404).json({
        success: false,
        message: "Approval not found",
      });
    }

    approval.payload_json = await addPresignedUrls(approval.payload_json);

    // NEW (stock-ledger): pending orders keep going for a deactivated ledger; the approval
    // screen shows this warning
    const payloadLedgerId = approval.payload_json && approval.payload_json.customer_ledger_id;
    if (payloadLedgerId) {
      approval.ledger_status_warning = await ledgerStatus.warningFor(db, payloadLedgerId);
    }

    return res.status(200).json({
      success: true,
      data: approval,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.getPayloadHistory = async (req, res) => {
  try {
    const history = await transactionApprovalModel.getPayloadHistory( req.params.approvalId, );
    return res.json({
      success: true,
      data: history,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.getNextOrderNumber = async (req, res) => {
  try {
    const { transaction_type } = req.query;
    const nextOrderNo = await transactionApprovalModel.getNextOrderNumber( transaction_type );
    return res.status(200).json({
      success: true,
      next_order_no: nextOrderNo,
    });

  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });

  }
};

// Receipt Multi Level Flow
exports.createReceiptApprovalRequest = async (req, res) => {
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const data = req.body;
    const employeeId = req.user.id;

    const config = await transactionApprovalConfigModel.getApprovalConfigByEmployee(employeeId);

    if (!config) {
      throw new Error("Approval configuration not found");
    }
    if (!config.junior_accountant_id) {
      throw new Error("Junior Accountant not assigned");
    }
    if (!config.senior_accountant_id) {
      throw new Error("Senior Accountant not assigned");
    }

    let attachment = null;
    if (req.file) {
      const uploaded = await uploadFileToMinio(req.file, "txn_receipt");
      attachment = uploaded.object_path;
    }

    const [userRows] = await connection.query(
      `SELECT name FROM users WHERE id = ?`,
      [employeeId],
    );
    const employeeName = userRows[0]?.name || "Employee";

    // entries may arrive as a JSON string (multipart) or object (json body)
    const payload = {
      ...data,
      entries:
        typeof data.entries === "string"
          ? JSON.parse(data.entries || "[]")
          : data.entries || [],
      attachment,
    };

    // NEW: the collection is recorded under the employee who collected it (the APK used to send
    // the ledger's primary employee); an office entry keeps the employee chosen in the form
    await applyReceiptPerformer(connection, payload, employeeId);

    const approvalId = await transactionApprovalModel.createApprovalRequest(connection, {
      transaction_type: "RECEIPT",
      created_by: employeeId,
      junior_accountant_id: config.junior_accountant_id,
      dispatcher_id: config.dispatcher_id || null, // unused in receipt flow, kept for schema consistency
      senior_accountant_id: config.senior_accountant_id,
      current_approver_id: config.junior_accountant_id,
      approval_level: "JUNIOR",
      payload_json: payload,
      current_status_message: `Pending at Junior Accountant ${config.junior_accountant_name}.`,
    });

    await transactionApprovalModel.createHistory(connection, {
      approval_id: approvalId,
      action: "CREATED",
      action_by: employeeId,
      action_level: "EMPLOYEE",
      remarks: "Receipt request submitted",
    });

    await transactionApprovalModel.createNotification(connection, {
      user_id: config.junior_accountant_id,
      approval_id: approvalId,
      module_type: "RECEIPT",
      notification_category: "APPROVAL",
      title: "New Receipt Request",
      message: `Receipt request generated by ${employeeName}.`,
      generated_by_id: employeeId,
      generated_by_name: employeeName,
    });

    await transactionApprovalModel.createNotification(connection, {
      user_id: employeeId,
      approval_id: approvalId,
      module_type: "RECEIPT",
      notification_category: "STATUS",
      title: "Receipt Request Status",
      message: `Your receipt request is pending for approval by ${config.junior_accountant_name}.`,
      generated_by_id: employeeId,
      generated_by_name: employeeName,
    });

    await connection.commit();

    return res.status(201).json({
      success: true,
      message: "Receipt request submitted for approval",
      approval_id: approvalId,
    });
  } catch (error) {
    await connection.rollback();
    return res.status(500).json({ success: false, message: error.message });
  } finally {
    connection.release();
  }
};

exports.markNotificationsRead = async (req, res) => {
  try {
    const userId = req.user.id;
    const { notification_ids } = req.body; // optional array; omit to mark all unread as read

    const result = await transactionApprovalModel.markNotificationsRead(
      userId,
      notification_ids || null,
    );

    return res.status(200).json({
      success: true,
      message: "Notifications marked as read",
      updated: result.affectedRows,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.createPurchaseApprovalRequest = async (req, res) => {
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const data = req.body;
    const employeeId = req.user.id;

    const config = await transactionApprovalConfigModel.getApprovalConfigByEmployee(employeeId);

    if (!config) {
      throw new Error("Approval configuration not found");
    }
    if (!config.junior_accountant_id) {
      throw new Error("Junior Accountant not assigned");
    }

    let orderBillImage = null;
    if (req.files?.orderBillImage?.[0]) {
      const uploaded = await uploadFileToMinio(req.files.orderBillImage[0], "txn_purchase");
      orderBillImage = uploaded.object_path;
    }

    const [userRows] = await connection.query(`SELECT name FROM users WHERE id = ?`, [employeeId]);
    const employeeName = userRows[0]?.name || "Employee";

    // items/extra_ledgers may arrive as JSON string (multipart) or object (json body)
    const payload = {
      ...data,
      items: typeof data.items === "string" ? JSON.parse(data.items || "[]") : data.items || [],
      extra_ledgers: typeof data.extra_ledgers === "string" ? JSON.parse(data.extra_ledgers || "[]") : data.extra_ledgers || [],
      orderBillImage,
    };

    const approvalId = await transactionApprovalModel.createApprovalRequest(connection, {
      transaction_type: "PURCHASE",
      created_by: employeeId,
      junior_accountant_id: config.junior_accountant_id,
      dispatcher_id: config.dispatcher_id,
      senior_accountant_id: config.senior_accountant_id,
      current_approver_id: config.junior_accountant_id,
      approval_level: "JUNIOR",
      payload_json: payload,
      current_status_message: `Pending at Junior Accountant ${config.junior_accountant_name}.`,
    });

    await transactionApprovalModel.createHistory(connection, {
      approval_id: approvalId,
      action: "CREATED",
      action_by: employeeId,
      action_level: "EMPLOYEE",
      remarks: "Purchase order submitted",
    });

    await transactionApprovalModel.createNotification(connection, {
      user_id: config.junior_accountant_id,
      approval_id: approvalId,
      module_type: "PURCHASE",
      notification_category: "APPROVAL",
      title: "New Purchase Order",
      message: `Purchase request generated by ${employeeName}.`,
      generated_by_id: employeeId,
      generated_by_name: employeeName,
    });

    await transactionApprovalModel.createNotification(connection, {
      user_id: employeeId,
      approval_id: approvalId,
      module_type: "PURCHASE",
      notification_category: "STATUS",
      title: "Purchase Order Status",
      message: `Your purchase order is pending for approval by ${config.junior_accountant_name}.`,
      generated_by_id: employeeId,
      generated_by_name: employeeName,
    });

    await connection.commit();

    return res.status(201).json({
      success: true,
      message: "Purchase order submitted for approval",
      approval_id: approvalId,
    });
  } catch (error) {
    await connection.rollback();
    return res.status(500).json({ success: false, message: error.message });
  } finally {
    connection.release();
  }
};

exports.createCreditNoteApprovalRequest = async (req, res) => {
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const data = req.body;
    const employeeId = req.user.id;

    // Normalize values that arrive as JSON-encoded strings from the Flutter client
    const originalSaleId =
      data.original_sale_id && data.original_sale_id !== "null" && data.original_sale_id !== "undefined"
        ? Number(data.original_sale_id)
        : null;

    const isConsignee = data.is_consignee === true || data.is_consignee === "true";

    const config = await transactionApprovalConfigModel.getApprovalConfigByEmployee(employeeId);

    if (!config) throw new Error("Approval configuration not found");
    if (!config.junior_accountant_id) throw new Error("Junior Accountant not assigned");
    if (!config.dispatcher_id) throw new Error("Dispatcher not assigned");
    if (!config.senior_accountant_id) throw new Error("Senior Accountant not assigned");

    let bill_t_image = null;
    if (req.files?.bill_t_image?.[0]) {
      const uploaded = await uploadFileToMinio(req.files.bill_t_image[0], "txn_creditNote");
      bill_t_image = uploaded.object_path;
    }

    let dispatch_doc_image = null;
    if (req.files?.dispatch_doc_image?.[0]) {
      const uploaded = await uploadFileToMinio(req.files.dispatch_doc_image[0], "txn_creditNote");
      dispatch_doc_image = uploaded.object_path;
    }

    const [userRows] = await connection.query(`SELECT name FROM users WHERE id = ?`, [employeeId]);
    const employeeName = userRows[0]?.name || "Employee";

    const payload = {
      ...data,
      original_sale_id: originalSaleId,
      is_consignee: isConsignee,
      items: typeof data.items === "string" ? JSON.parse(data.items || "[]") : data.items || [],
      bill_references:
        typeof data.bill_references === "string"
          ? JSON.parse(data.bill_references || "[]")
          : data.bill_references || [],
      // NEW (1 Jan 2027, Package 10): Extra Ledger rows (posted when the request is approved)
      extra_ledgers: typeof data.extra_ledgers === "string" ? JSON.parse(data.extra_ledgers || "[]") : data.extra_ledgers || [],
      bill_t_image,
      dispatch_doc_image,
    };
    require("../../utils/extraLedgerCheck").assertExtraLedgers(payload.extra_ledgers); // NEW (Package 10): ledger required

    const approvalId = await transactionApprovalModel.createApprovalRequest(connection, {
      transaction_type: "CREDIT_NOTE",
      created_by: employeeId,
      junior_accountant_id: config.junior_accountant_id,
      dispatcher_id: config.dispatcher_id,
      senior_accountant_id: config.senior_accountant_id,
      current_approver_id: config.junior_accountant_id,
      approval_level: "JUNIOR",
      payload_json: payload,
      current_status_message: `Pending at Junior Accountant ${config.junior_accountant_name}.`,
    });

    await transactionApprovalModel.createHistory(connection, {
      approval_id: approvalId,
      action: "CREATED",
      action_by: employeeId,
      action_level: "EMPLOYEE",
      remarks: "Credit note request submitted",
    });

    await transactionApprovalModel.createNotification(connection, {
      user_id: config.junior_accountant_id,
      approval_id: approvalId,
      module_type: "CREDIT_NOTE",
      notification_category: "APPROVAL",
      title: "New Credit Note Request",
      message: `Credit note request generated by ${employeeName}.`,
      generated_by_id: employeeId,
      generated_by_name: employeeName,
    });

    await transactionApprovalModel.createNotification(connection, {
      user_id: employeeId,
      approval_id: approvalId,
      module_type: "CREDIT_NOTE",
      notification_category: "STATUS",
      title: "Credit Note Status",
      message: `Your credit note request is pending for approval by ${config.junior_accountant_name}.`,
      generated_by_id: employeeId,
      generated_by_name: employeeName,
    });

    await connection.commit();

    return res.status(201).json({
      success: true,
      message: "Credit note submitted for approval",
      approval_id: approvalId,
    });
  } catch (error) {
    await connection.rollback();
    // CHANGED (Package 10): a refused extra ledger row answers 400 (was always 500)
    return res.status(String(error.code || "").startsWith("EXTRA_LEDGER") ? 400 : 500).json({ success: false, message: error.message, ...(String(error.code || "").startsWith("EXTRA_LEDGER") ? { error_type: error.code } : {}) });
  } finally {
    connection.release();
  }
};