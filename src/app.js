const express = require('express');
const cors = require('cors');
require('dotenv').config();

const app = express();

app.use(cors());

// app.use(express.json());
// app.use(express.urlencoded({ extended: true }));
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ limit: "50mb", extended: true }));

app.use((req, res, next) => {
    const start = Date.now();

    console.log(`[START] ${req.method} ${req.originalUrl}`);

    res.on("finish", () => {
        const duration = Date.now() - start;
        console.log( `[END] ${req.method} ${req.originalUrl} ${res.statusCode} (${duration}ms)` );
    });

    next();
});


const departmentRoute = require("../src/routes/department.routes");
const jobRoleRoute = require("../src/routes/jobRole.routes");
const authRoutes = require('../src/routes/auth.routes');
const userDocumentRoute = require("../src/routes/userDocument.routes");
const pincodeRoute = require("../src/routes/pincode.routes");
const uploadEmpSalaryRoute = require("../src/routes/uploadEmpSalary.routes");
const empAttendanceRoute = require("../src/routes/empAttendance.routes");
const empSalaryRoute = require("../src/routes/empSalary.routes");
const empDailySalaryRoute = require("../src/routes/empDailySalary.routes");
const locationRoute = require("../src/routes/location.routes");
const uploadRoute = require("../src/routes/upload.routes");
const documentRoute = require("../src/routes/document.routes");
const leegalityRoute = require("../src/routes/esign.routes");
const leegalityWebhookRoute = require("../src/routes/leegalityWebhook.routes");

const EmpExpensesRoute = require("../src/routes/EmpExpense.route");
const customerRoute = require("../src/routes/customer.routes");
const visitRoute = require("../src/routes/visit.routes");
const gstVerificationRoute = require("../src/routes/gst.routes");
const distributorOnBoardingRoute = require("../src/routes/distributor.routes");
const panVerificationRoute = require("../src/routes/panVerification.route");
const digioVerificationRoute = require("../src/routes/digioKyc.routes");
const distributorDigioRoute = require("../src/routes/distributorDigio.routes");
const companyRoute = require("../src/routes/company.routes");
const stockGroupRoute = require("../src/routes/stockGroup.routes");
const stockCategoryRoute = require("../src/routes/stockCategory.routes");
const teamRoute = require("../src/routes/team.routes");
const visitTargetRoute = require("../src/routes/visitTarget.routes");
const dailyReportRoute = require("../src/routes/dailyReport.route");
const rollingUserRoute = require("../src/routes/rollingUser.routes");
const empTargetRoute = require("../src/routes/empTarget.routes");
const godownRoute = require("../src/routes/godown.routes");
const unitOfMeasureRoute = require("../src/routes/unit.routes");
const stockItemRoute = require("../src/routes/stockItem.routes");
const accountGroupRoute = require("../src/routes/accountGroup.routes");
const ledgerRoute = require("../src/routes/ledger.routes");
const voucherRoute = require("../src/routes/voucherType.routes");
const materialManufacturingRoute = require("../src/routes/materialManufacturing.routes");
const stockTransferRoute = require("../src/routes/stockTransfer.route");
const retailerRoute = require("../src/routes/retailer.routes");
const retailerAssignmentRoute = require("../src/routes/retailerAssignment.routes");
const generateVoucherRoute = require("../src/routes/generateVoucher.routes");
const purchaseTxnMasterRoute = require("../src/routes/purchaseTxnMaster.routes");
const partyLedgerReportRoute = require("../src/routes/partyLedgerReport.routes");
const paymentTxnRoute = require("../src/routes/payment.route");
const salesTxnRoute = require("../src/routes/sales.routes");
const receiptTxnRoute = require("../src/routes/receipt.routes");
const creditNoteTxnRoute = require("../src/routes/creditNote.routes");
const debitNoteTxnRoute = require("../src/routes/debitNote.routes");
const contraTxnRoute = require("../src/routes/contra.routes");
const journalTxnRoute = require("../src/routes/journal.routes");
const partyTransactionReportRoute = require("./routes/partyTransactionReport.routes");
const voucherCancelRoute = require("./routes/voucherCancel.routes"); // NEW (Dec 2026): Tally-like voucher cancellation
const voucherEditRoute = require("./routes/voucherEdit.routes"); // NEW (31 Dec 2026): edit details of a cancelled voucher
const voucherRepostRoute = require("./routes/voucherRepost.routes"); // NEW (31 Dec 2026): full edit of a cancelled voucher
const distributorCreditReportRoute = require("./routes/distributorCreditReport.routes"); // NEW (31 Dec 2026): Distributor Credit Report
const teamLedgerRoute = require("./routes/teamLedger.routes"); // NEW (31 Dec 2026, Package 9): Team Ledgers + CRM Aging Report
const transactionApprovalConfig = require("../src/routes/transaction-flow/transactionApprovalConfig.routes")
// for sales order request in apk
const transactionApproval = require("../src/routes/transaction-flow/transactionApproval.routes");
const visitTargetTemplate = require("../src/routes/visitTargetTemplate.routes");
const receiptApproval = require("../src/routes/transaction-flow/receiptApproval.routes");
const empPaymentHold = require("../src/routes/empPaymentHold.routes");
const transactionDocumentRoute = require("../src/routes/reports/transactionDocuments.routes");
const itemStockReportRoute = require("../src/routes/reports/itemStockReport.routes"); // NEW (stock-ledger)
const testRoute = require("../src/routes/test.route");
const generateOfferLetterRoute = require("../src/routes/documents/offerLetter.routes")
const hrDraftRoute = require("../src/routes/hrDraft.routes"); // NEW (Dec 2026 - Package HR): letter + create-user drafts
const penaltyRoute = require("../src/routes/penalty.routes")
const whatsappRoutes = require("../src/routes/whatsapp.routes");
// const reminderRoute = require("../src/routes/reminder.routes");
const companyHolidayRoutes  =require("../src/routes/companyHoliday.routes");
const demoRoute  = require("../src/routes/product-demo/productDemo.routes");
const cropRoute = require('../src/routes/product-demo/cropRoutes');
const todayPriorityRoute = require('../src/routes/employee-performance/todayPriority.routes');
const EmpPerformanceTrackerRoute = require("../src/routes/employee-performance/performance.routes");
const assignTaskRoute = require("../src/routes/employee-performance/task.routes");
const collectionAreaRoute = require("../src/routes/assign-area-to-emp/collectionArea.routes");
const teamOverviewRoute = require("../src/routes/teams/teamOverview.routes");
const dashboardAnalyticsRoute = require("../src/routes/dashboardAnalytics.routes");
const beatPlanRoute = require("../src/routes/beatPlan.routes");
const chatRoute = require("../src/routes/chat.routes");
const permissionRoute = require("../src/routes/permission.routes");
const monthlySummaryofEmp = require("../src/routes/monthSummary.routes");
const groupLocationTracking = require("../src/routes/groupTracking.routes");
const businessPlanRoute = require("../src/routes/business-plan/businessPlan.routes");
const advanceBookingRoute = require("../src/routes/abs/abs.routes");
const cropCatalogRoute = require("../src/routes/crop-catalog/cropCatalog.routes");
const additionalDiscountRoute = require("../src/routes/additional-discount/adr.routes");
const leaveRequestRoute = require("../src/routes/leaveRequest.routes");
const holidayAttendanceRoute = require("../src/routes/holidayAttendance.routes"); // NEW (Package X)
const accountSubGroupRoute = require("../src/routes/accountSubGroup.routes");
const myHistoryRoute = require("../src/routes/myHistory.routes"); // NEW — My Order History
const agreementRequestRoute = require("../src/routes/agreementRequest.routes"); // NEW — agreement requests
const dayEndSummaryRoute = require("../src/routes/dayEndSummary.routes"); // NEW (crm10) — Day Over summary
const penaltyRequestRoute = require("../src/routes/penaltyRequest.routes"); // NEW (crm11) — Penalty Requests
const careersPublicRoute = require("../src/routes/careers/careersPublic.routes"); // NEW (careers) — website job openings + apply (no login)
const careersRoute = require("../src/routes/careers/careers.routes"); // NEW (careers) — CRM job openings + applications
const transactionDraftRoute = require("../src/routes/transactionDraft.routes"); // NEW (transaction drafts)
const incentiveRoute = require("../src/routes/incentive.routes"); // NEW (Incentive Management, Release 1)

// Health check
app.get('/', (req, res) => {
  res.send('CRM API is running');
});

// Routes
app.use('/auth', authRoutes);
app.use('/department', departmentRoute);
app.use(jobRoleRoute);
app.use(userDocumentRoute);
app.use(pincodeRoute);
app.use(uploadEmpSalaryRoute);
app.use(empAttendanceRoute);
app.use(empSalaryRoute);
app.use(empDailySalaryRoute);
app.use(locationRoute);
app.use(uploadRoute);
app.use(documentRoute);
app.use(leegalityRoute);
app.use(leegalityWebhookRoute);

app.use(EmpExpensesRoute);
app.use(customerRoute);
app.use(visitRoute);
app.use(gstVerificationRoute);
app.use(distributorOnBoardingRoute);
app.use(panVerificationRoute);
app.use(digioVerificationRoute);
app.use(distributorDigioRoute);
app.use(companyRoute);
app.use(stockGroupRoute);
app.use(stockCategoryRoute);
app.use(teamRoute);
app.use(visitTargetRoute);
app.use(dailyReportRoute);
app.use(rollingUserRoute);
app.use(empTargetRoute);
app.use(godownRoute);
app.use(unitOfMeasureRoute);
app.use(stockItemRoute);
app.use(accountGroupRoute);
app.use(ledgerRoute);
app.use(voucherRoute);
app.use(materialManufacturingRoute);
app.use(stockTransferRoute);
app.use(retailerRoute);
app.use(retailerAssignmentRoute);
app.use(generateVoucherRoute);
app.use(purchaseTxnMasterRoute);
app.use(partyLedgerReportRoute);
app.use(paymentTxnRoute);
app.use(salesTxnRoute);
app.use(receiptTxnRoute);
app.use(creditNoteTxnRoute);
app.use(debitNoteTxnRoute);
app.use(contraTxnRoute);
app.use(journalTxnRoute);
app.use(partyTransactionReportRoute);
app.use(voucherCancelRoute); // NEW (Dec 2026)
app.use(voucherEditRoute); // NEW (31 Dec 2026)
app.use(voucherRepostRoute); // NEW (31 Dec 2026)
app.use(distributorCreditReportRoute); // NEW (31 Dec 2026)
app.use(teamLedgerRoute); // NEW (31 Dec 2026, Package 9)
app.use(transactionApprovalConfig);
app.use(transactionApproval);
app.use(visitTargetTemplate);
app.use(receiptApproval);
app.use(empPaymentHold);
app.use(transactionDocumentRoute);
app.use(itemStockReportRoute); // NEW (stock-ledger) — GET /reports/item-stock
app.use(testRoute);
app.use(generateOfferLetterRoute)
app.use(hrDraftRoute); // NEW (Dec 2026 - Package HR)
// app.use(reminderRoute);
app.use(penaltyRoute)
app.use("/api/whatsapp", whatsappRoutes);
app.use(companyHolidayRoutes);
app.use(demoRoute);
app.use(cropRoute);
app.use(todayPriorityRoute);
app.use(EmpPerformanceTrackerRoute);
app.use(assignTaskRoute);
app.use(collectionAreaRoute);
app.use(teamOverviewRoute);
app.use(monthlySummaryofEmp);
app.use("/beat-plan",beatPlanRoute);
app.use("/chat",chatRoute);
app.use("/permissions",permissionRoute);
app.use("/dashboard-analytics",dashboardAnalyticsRoute);
app.use("/business-plan", businessPlanRoute);
app.use("/abs", advanceBookingRoute);
app.use("/crop-catalog", cropCatalogRoute);
app.use("/additional-discount", additionalDiscountRoute);
app.use(leaveRequestRoute);
app.use(holidayAttendanceRoute); // NEW (Package X): holiday attendance permission
app.use(accountSubGroupRoute);
app.use(myHistoryRoute); // NEW
app.use(agreementRequestRoute); // NEW
app.use(dayEndSummaryRoute); // NEW (crm10)
app.use(penaltyRequestRoute); // NEW (crm11)
app.use("/public/careers", careersPublicRoute); // NEW (careers)
app.use("/careers", careersRoute); // NEW (careers)
app.use(transactionDraftRoute); // NEW (transaction drafts)
app.use(incentiveRoute); // NEW (Incentive Management, Release 1)
app.use( groupLocationTracking),



// 404 handler
app.use((req, res) => {
  res.status(404).json({ message: 'Route not found' });
});

module.exports = app;