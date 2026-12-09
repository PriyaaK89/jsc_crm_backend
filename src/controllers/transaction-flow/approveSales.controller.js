const db = require("../../config/db");
const transactionApprovalModel = require("../../models/transaction-flow/transactionApproval.model");
const { validateApprover } = require("./validation");
const salesApprovalService = require("../../services/sales/createSalesTransaction.service");
const adrSales = require("../../services/additional-discount/adrSalesIntegration");
const { uploadFileToMinio,getPresignedUrl, fetchMinioObjectAsBuffer } = require("../../utils/fileUpload");
const salesOrderNotifications = require("../../services/sales/salesOrderNotifications.service");
const { applySalesPerformer } = require("../../utils/activityOwner"); // NEW — activity owner
const ledgerModel = require("../../models/ledger.model");
const {formatMobileForWhatsapp, formatOrderNoForWhatsapp} = require("../../utils/helper");
const stockQuery = require("../../services/stock/stockQuery"); // NEW (stock-ledger)
const ledgerStatus = require("../../services/ledger/ledgerStatus"); // NEW (stock-ledger)

exports.approveSalesOrder = async (req, res) => {
  const connection = await db.getConnection();
  // let whatsappTask = null;

  try {
    await connection.beginTransaction();

    const approvalId = req.params.approvalId;
    const remarks = req.body.remarks || "";
    const userId = req.user.id;

    // NEW (stock-ledger): lock first, then re-read; a second request for the same approval
    // waits here and then finds it no longer pending, so stock is posted only once
    const locked = await transactionApprovalModel.lockApprovalForUpdate(connection, approvalId);
    if (!locked) {
      throw new Error("Approval request not found");
    }
    if (locked.status !== "PENDING") {
      const err = new Error(`This order is already ${String(locked.status).toLowerCase()}`);
      err.httpStatus = 409;
      err.code = "APPROVAL_NOT_PENDING";
      throw err;
    }

    const approval = await transactionApprovalModel.getApprovalById(approvalId);

    if (!approval) {
      throw new Error("Approval request not found");
    }

    const newPayload = req.body.payload_json
      ? (typeof req.body.payload_json === "string" ? JSON.parse(req.body.payload_json) : JSON.parse(JSON.stringify(req.body.payload_json)))
      : JSON.parse(JSON.stringify(approval.payload_json));

    const oldPayload = JSON.parse(JSON.stringify(approval.payload_json));

    validateApprover(approval, userId);

    // Additional discount: re-check the ADR lines of the (possibly edited) order and
    // re-reserve them under a row lock (no-op for orders without ADR lines)
    await adrSales.syncOrder(connection, approvalId, newPayload, { userId });

    await transactionApprovalModel.completeApprovalNotification(connection, approvalId, userId);

    let nextApprover = null;
    let nextLevel = null;
    let employeeMessage = "";
    let approverMessage = "";

    // Capture file references BEFORE MinIO upload
    // so buffers are still available for WhatsApp upload later
    const dispatchDocFile = req.files?.dispatch_doc_image?.[0] || null;
    const billTFile       = req.files?.bill_t_image?.[0]       || null;

    if (dispatchDocFile) {
      const uploaded = await uploadFileToMinio(dispatchDocFile, "txn_sales");
      newPayload.dispatch_doc_image = uploaded.object_path;
    }

    if (billTFile) {
      const uploaded = await uploadFileToMinio(billTFile, "txn_sales");
      newPayload.bill_t_image = uploaded.object_path;
    }

    const isModified = JSON.stringify(oldPayload) !== JSON.stringify(newPayload);

    const recipientName =
      approval.ledger_name   || newPayload.ledger_name   ||
      approval.customer_name || newPayload.customer_name ||
      "Customer";

    // Fetch customer phone once — used by WhatsApp at JUNIOR and DISPATCHER levels
    const rawPhone = await ledgerModel.getLedgerContactById(
  newPayload.customer_ledger_id
);
    const recipientPhone = formatMobileForWhatsapp(rawPhone);

    if (isModified) {
      await transactionApprovalModel.createPayloadHistory(connection, {
        approval_id:    approvalId,
        modified_by:    userId,
        modified_level: approval.approval_level,
        old_payload:    oldPayload,
        new_payload:    newPayload,
      });
    }

    const modificationData = {
      payload_json:     newPayload,
      is_bill_modified: isModified ? 1 : approval.is_bill_modified,
      modified_by:      isModified ? userId : approval.modified_by,
      modified_at:      isModified ? new Date() : approval.modified_at,
    };

    const employeeName = approval.employee_name || approval.created_by_name || "Employee";

    await transactionApprovalModel.createHistory(connection, {
      approval_id:  approvalId,
      action:       "APPROVED",
      action_by:    userId,
      action_level: approval.approval_level,
      remarks,
    });

    // ── JUNIOR → DISPATCHER ──────────────────────────────────────────────
    if (approval.approval_level === "JUNIOR") {
      nextApprover = approval.dispatcher_id;
      nextLevel    = "DISPATCHER";

      employeeMessage = `Sales Order approved by ${approval.junior_name} (Junior Accountant). Pending at ${approval.dispatcher_name} (Dispatcher).`;
      approverMessage = `Sales Order approved by Junior Accountant (${approval.junior_name}) and order generated by ${employeeName}. Pending for your approval.`;

      await transactionApprovalModel.updateApproval(connection, approvalId, {
        ...modificationData,
        current_approver_id:    nextApprover,
        approval_level:         nextLevel,
        status:                 "PENDING",
        remarks,
        current_status_message: "Pending at Dispatcher",
      });

      await transactionApprovalModel.updateStatusNotification(connection, approvalId, employeeMessage);

      //  JUNIOR approval → send order_confirmed to customer
      // whatsappTask = () =>
      //   salesOrderNotifications.sendOrderConfirmedNotification({
      //     phone:         recipientPhone,
      //     recipientName,
      //     orderNo:       formatOrderNoForWhatsapp(newPayload.order_no || approval.order_no),
      //     orderDate:     newPayload.order_date  || approval.created_at,
      //     amount:        newPayload.grand_total || newPayload.total_amount || 0,
      //   }).catch((err) =>
      //     console.error("[WhatsApp] order_confirmed failed:", err.message)
      //   );

    // ── DISPATCHER → SENIOR ──────────────────────────────────────────────
    } else if (approval.approval_level === "DISPATCHER") {
      nextApprover = approval.senior_accountant_id;
      nextLevel    = "SENIOR";

      employeeMessage = `Sales Order approved by ${approval.dispatcher_name} (Dispatcher). Pending at ${approval.senior_name}.`;
      approverMessage = `Sales Order approved by Dispatcher (${approval.dispatcher_name}) order generated by ${employeeName}. Pending for your approval.`;

      await transactionApprovalModel.updateApproval(connection, approvalId, {
        ...modificationData,
        current_approver_id:    nextApprover,
        approval_level:         nextLevel,
        status:                 "PENDING",
        remarks,
        current_status_message: "Pending at Senior Accountant",
      });

      await transactionApprovalModel.updateStatusNotification(connection, approvalId, employeeMessage);

      //  DISPATCHER approval → send order_dispatched_image to customer
      // whatsappTask = () =>
      //   salesOrderNotifications.sendOrderDispatchedNotification({
      //     phone:              recipientPhone,
      //     recipientName,
      //     orderNo:            formatOrderNoForWhatsapp(newPayload.order_no || approval.order_no),
      //     transportName:      newPayload.transport_name || "",
      //     biltyNo:            newPayload.bilty_no       || newPayload.bill_t_no || "",
      //     biltyImageBuffer:   billTFile ? billTFile.buffer   : null,
      //     biltyImageMimeType: billTFile ? billTFile.mimetype : null,
      //   }).catch((err) =>
      //     console.error("[WhatsApp] order_dispatched_image failed:", err.message)
      //   );

    // ── SENIOR → FINALIZE ────────────────────────────────────────────────
    } else if (approval.approval_level === "SENIOR") {
      // NEW: the sale is recorded under the employee who raised the order (also fixes requests
      // that were raised before this update and are still pending)
      await applySalesPerformer(connection, newPayload, approval.created_by);
      // CHANGED (stock-ledger): short stock no longer refuses the approval; the Senior
      // Accountant confirms the negative-stock warning (confirm_negative_stock = 1)
      const result = await salesApprovalService.executeApprovedSales(
        connection,
        newPayload,
        approval.created_by,
        { allowNegative: true, confirmNegative: stockQuery.isConfirmed(req.body.confirm_negative_stock) },
      );

      // Additional discount: reserved quantity -> used, linked to the posted sales lines
      await adrSales.consumeOrder(connection, approvalId, { saleId: result.saleId, voucher_no: result.voucher_no, salesItemIds: result.salesItemIds }, userId);

      await transactionApprovalModel.updateApproval(connection, approval.id, {
        ...modificationData,
        status:                 "APPROVED",
        current_approver_id:    null,
        approval_level:         "SENIOR",
        remarks,
        current_status_message: `Approved. Sales Voucher ${result.voucher_no} generated`,
        approved_at:            new Date(),
        final_transaction_id:   result.saleId,
      });

      employeeMessage = `Sales Order approved by ${approval.senior_name} (Senior Accountant). Sales Voucher ${result.voucher_no} generated successfully.`;
      await transactionApprovalModel.updateStatusNotification(connection, approvalId, employeeMessage);

      //  No WhatsApp at Senior level — whatsappTask stays null
    }

    // ── Internal notifications ───────────────────────────────────────────

    if (nextApprover) {
      await transactionApprovalModel.createNotification(connection, {
        user_id:               nextApprover,
        approval_id:           approvalId,
        module_type:           "SALES",
        notification_category: "APPROVAL",
        title:                 "Sales Approval Pending",
        message:               approverMessage,
        generated_by_id:       approval.created_by,
        generated_by_name:     employeeName,
      });
    }

    await transactionApprovalModel.createNotification(connection, {
      user_id:               approval.created_by,
      approval_id:           approvalId,
      module_type:           "SALES",
      notification_category: "STATUS",
      title:                 "Sales Order Status",
      message:               employeeMessage,
      generated_by_id:       approval.created_by,
      generated_by_name:     employeeName,
    });

    // NEW (stock-ledger): orders already in the approval flow continue for a deactivated
    // ledger, with a warning to the approver
    const ledgerWarning = await ledgerStatus.warningFor(
      connection,
      newPayload.customer_ledger_id || oldPayload.customer_ledger_id,
    );

    // ── Commit DB first, then fire WhatsApp ──────────────────────────────
    // WhatsApp is fire-and-forget: its failure must never roll back the DB
    await connection.commit();

    // if (whatsappTask) whatsappTask();

    return res.status(200).json({
      success: true,
      message: "Approved successfully",
      ...(ledgerWarning ? { ledger_status_warning: ledgerWarning } : {}),
    });

  } catch (error) {
    await connection.rollback();
    // NEW (stock-ledger): negative stock needs the approver's confirmation (nothing was saved)
    if (error.code === "NEGATIVE_STOCK_CONFIRM") {
      return res.status(409).json({
        success: false,
        message: error.message,
        error_type: "NEGATIVE_STOCK_CONFIRM",
        stock_warnings: error.stockWarnings || [],
      });
    }
    if (error.code === "APPROVAL_NOT_PENDING") {
      return res.status(409).json({ success: false, message: error.message, error_type: error.code });
    }
    return res.status(500).json({ success: false, message: error.message });
  } finally {
    connection.release();
  }
};

exports.sendSalesOrderWhatsapp = async (req, res) => {
  try {
    const { approvalId } = req.params;
    const { level } = req.body || {};

    if (!["JUNIOR", "DISPATCHER"].includes(level)) {
      return res.status(400).json({ success: false, message: "Invalid or unsupported level for WhatsApp notification" });
    }

    const approval = await transactionApprovalModel.getApprovalById(approvalId);
    if (!approval) {
      return res.status(404).json({ success: false, message: "Approval request not found" });
    }


    const payload = approval.payload_json;

    if (typeof payload.items === "string") {
  try {
    payload.items = JSON.parse(payload.items);
  } catch (e) {
    console.warn("Failed to parse payload.items:", e.message);
    payload.items = [];
  }
}
console.log("payload.items type:", typeof payload.items, "isArray:", Array.isArray(payload.items));
console.log("payload.items value:", payload.items);
console.log("customer_ledger_id being looked up:", payload?.customer_ledger_id, typeof payload?.customer_ledger_id);
 console.log("customer_ledger_id being looked up:", payload?.customer_ledger_id, typeof payload?.customer_ledger_id);

    const recipientName =
      approval.ledger_name   || payload.ledger_name ||
      approval.customer_name || payload.customer_name ||
      "Customer";

    const rawPhone = await ledgerModel.getLedgerContactById(payload.customer_ledger_id);
    const recipientPhone = formatMobileForWhatsapp(rawPhone);

    if (!recipientPhone) {
      return res.status(400).json({ success: false, message: "No valid contact number for this customer" });
    }

    let response;

    if (level === "JUNIOR") {
      response = await salesOrderNotifications.sendOrderConfirmedNotification({
        phone:      recipientPhone,
        recipientName,
        orderNo:    formatOrderNoForWhatsapp(payload.order_no || approval.order_no),
        orderDate:  payload.order_date  || approval.created_at,
        amount:     payload.grand_total || payload.total_amount || 0,
        items:      payload.items || [],
      });
    } else {
      if (!payload.bill_t_image) {
        return res.status(400).json({
          success: false,
          message: "No Bill-T image found for this order — cannot send dispatch WhatsApp message",
        });
      }

      const { buffer, mimeType } = await fetchMinioObjectAsBuffer(payload.bill_t_image);

      response = await salesOrderNotifications.sendOrderDispatchedNotification({
        phone:              recipientPhone,
        recipientName,
        orderNo:            formatOrderNoForWhatsapp(payload.order_no || approval.order_no),
        transportName:      payload.transport_name || "",
        biltyNo:            payload.bilty_no || payload.bill_t_no || "",
        biltyImageBuffer:   buffer,
        biltyImageMimeType: mimeType,
      });
    }

    if (!response) {
      // Service returned undefined = it silently skipped (no phone/no image at send-time)
      return res.status(400).json({
        success: false,
        message: "WhatsApp notification was not sent — check phone number and required attachments",
      });
    }

    return res.status(200).json({
      success: true,
      message: "WhatsApp notification sent",
      messageId: response?.messages?.[0]?.id,
    });
  } catch (err) {
    console.error("[WhatsApp] sendSalesOrderWhatsapp failed:", err.response?.data || err.message);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// exports.approveSalesOrder = async (req, res) => {
//   const connection = await db.getConnection();
//   let whatsappTask = null;

//   try {
//     await connection.beginTransaction();

//     const approvalId = req.params.approvalId;
//     const remarks = req.body.remarks || "";
//     const userId = req.user.id;

//     const approval = await transactionApprovalModel.getApprovalById(approvalId);

//     if (!approval) {
//       throw new Error("Approval request not found");
//     }
//     // const newPayload = req.body.payload_json || approval.payload_json;
//     // const oldPayload = approval.payload_json;

// //     const newPayload =
// //   req.body.payload_json
// //     ? JSON.parse(JSON.stringify(req.body.payload_json))
// //     : JSON.parse(JSON.stringify(approval.payload_json));

// // const oldPayload =
// //   JSON.parse(JSON.stringify(approval.payload_json));

// const newPayload = req.body.payload_json
//   ? (typeof req.body.payload_json === "string"
//       ? JSON.parse(req.body.payload_json)          // multipart → string → parse
//       : JSON.parse(JSON.stringify(req.body.payload_json))) // json body → object → clone
//   : JSON.parse(JSON.stringify(approval.payload_json));

// const oldPayload = JSON.parse(JSON.stringify(approval.payload_json));

//     validateApprover(approval, userId);

//     // await transactionApprovalModel.markApprovalNotificationCompleted( connection, approvalId, userId );
//     await transactionApprovalModel.completeApprovalNotification( connection, approvalId, userId );

//     let nextApprover = null;
//     let nextLevel = null;
//     let employeeMessage = "";
//     let approverMessage = "";

//     if (req.files?.dispatch_doc_image?.[0]) {
//       const uploaded = await uploadFileToMinio(
//         req.files.dispatch_doc_image[0],
//         "txn_sales",
//       );
//       newPayload.dispatch_doc_image = uploaded.object_path;
//     }

//     if (req.files?.bill_t_image?.[0]) {
//       const uploaded = await uploadFileToMinio(
//         req.files.bill_t_image[0],
//         "txn_sales",
//       );
//       newPayload.bill_t_image = uploaded.object_path;
//     }

//     const isModified =
//       JSON.stringify(oldPayload) !== JSON.stringify(newPayload);

//         const recipientName =
//       approval.ledger_name || newPayload.ledger_name ||
//       approval.customer_name || newPayload.customer_name ||
//       "Customer";

// const recipientPhone = await ledgerModel.getLedgerContactById(newPayload.customer_ledger_id);

//     if (isModified) {
//       await transactionApprovalModel.createPayloadHistory(connection, {
//         approval_id: approvalId,
//         modified_by: userId,
//         modified_level: approval.approval_level,
//         old_payload: oldPayload,
//         new_payload: newPayload,
//       });
//     }
//     const modificationData = {
//       payload_json: newPayload,
//       is_bill_modified: isModified ? 1 : approval.is_bill_modified,
//       modified_by: isModified ? userId : approval.modified_by,
//       modified_at: isModified ? new Date() : approval.modified_at,
//     };
//     const employeeName = approval.employee_name || approval.created_by_name || "Employee";

//     await transactionApprovalModel.createHistory(connection, {
//       approval_id: approvalId,
//       action: "APPROVED",
//       action_by: userId,
//       action_level: approval.approval_level,
//       remarks,
//     });

//     /* JUNIOR -> DISPATCHER */
//     if (approval.approval_level === "JUNIOR") {
//       nextApprover = approval.dispatcher_id;
//       nextLevel = "DISPATCHER";

//       // employeeMessage = "Sales Order approved by Junior Accountant. Pending at Dispatcher.";
//       employeeMessage = `Sales Order approved by ${approval.junior_name} (Junior Accountant). Pending at ${approval.dispatcher_name} (Dispatcher).`;
//       approverMessage = `Sales Order approved by Junior Accountant (${approval.junior_name}) and order generated by ${employeeName}. Pending for your approval.`;

//       await transactionApprovalModel.updateApproval(connection, approvalId, {
//         ...modificationData,
//         current_approver_id: nextApprover,
//         approval_level: nextLevel,
//         status: "PENDING",
//         remarks,
//         current_status_message: "Pending at Dispatcher",
//       });
//       await transactionApprovalModel.updateStatusNotification(
//   connection,
//   approvalId,
//   employeeMessage
// );
//     } else if (approval.approval_level === "DISPATCHER") {
//       /* DISPATCHER -> SENIOR */
//       nextApprover = approval.senior_accountant_id;
//       nextLevel = "SENIOR";

//       // employeeMessage = "Sales Order approved by Dispatcher. Pending at Senior Accountant.";
//       employeeMessage = `Sales Order approved by ${approval.dispatcher_name} (Dispatcher). Pending at ${approval.senior_name}.`;
//       approverMessage = `Sales Order approved by Dispatcher (${approval.dispatcher_name}) order generated by ${employeeName}. Pending for your approval.`;
//       await transactionApprovalModel.updateApproval(connection, approvalId, {
//         ...modificationData,
//         current_approver_id: nextApprover,
//         approval_level: nextLevel,
//         status: "PENDING",
//         remarks,
//         current_status_message: "Pending at Senior Accountant",
//       });
//       await transactionApprovalModel.updateStatusNotification( connection, approvalId, employeeMessage );
//     } else if (approval.approval_level === "SENIOR") {
//       const result = await salesApprovalService.executeApprovedSales(
//         connection,
//         newPayload,
//         approval.created_by,
//       );

//       await transactionApprovalModel.updateApproval(connection, approval.id, {
//         ...modificationData,
//         status: "APPROVED",
//         current_approver_id: null,
//         approval_level: "SENIOR",
//         remarks,
//         current_status_message: `Approved. Sales Voucher ${result.voucher_no} generated`,
//         approved_at: new Date(),
//         final_transaction_id: result.saleId,
//       });
//       employeeMessage = `Sales Order approved by ${approval.senior_name} (Senior Accountant). Sales Voucher ${result.voucher_no} generated successfully.`;
//       await transactionApprovalModel.updateStatusNotification( connection, approvalId, employeeMessage );
//       // employeeMessage = `Sales Order approved successfully. Sales ID: ${result.saleId}`;
//     }

//     /* NEXT APPROVER NOTIFICATION  */
//     if (nextApprover) {
//       await transactionApprovalModel.createNotification(connection, {
//         user_id: nextApprover,
//         approval_id: approvalId,
//         module_type: "SALES",
//         notification_category: "APPROVAL",
//         title: "Sales Approval Pending",
//         message: approverMessage,
//          generated_by_id: approval.created_by,
//     generated_by_name: employeeName,
//       });
//     }

//     /* EMPLOYEE STATUS NOTIFICATION  */
//     await transactionApprovalModel.createNotification(connection, {
//       user_id: approval.created_by,
//       approval_id: approvalId,
//       module_type: "SALES",
//       notification_category: "STATUS",
//       title: "Sales Order Status",
//       message: employeeMessage,
//         generated_by_id: approval.created_by,
//   generated_by_name: employeeName,
//     });

//     await connection.commit();

//     return res.status(200).json({
//       success: true,
//       message: "Approved successfully",
//     });
//   } catch (error) {
//     await connection.rollback();

//     return res.status(500).json({
//       success: false,
//       message: error.message,
//     });
//   } finally {
//     connection.release();
//   }
// };
