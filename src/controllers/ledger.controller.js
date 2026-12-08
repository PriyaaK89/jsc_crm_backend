const {
  createLedger, createLedgerBankDetails, createLedgerOtherDetails, resolveLedgerGeo, updateLedgerGeoModel,
  createLedgerInterestConfigs, findLedgerByName, getLedgersModel, getLedgerCountModel, getLedgerByIdModel,
  updateLedgerModel, updateLedgerBankDetailsModel, replaceLedgerInterestConfigsModel, updateLedgerOtherDetailsModel,
  deleteLedgerModel, getLedgerDropdownModel, reassignLedgerEmployeeModel, getCurrentLedgerBalance, getMyAssignedLedgersModel, getLedgerWhatsappData,  findLedgerByGstNo, findLedgerByContact
} = require("../models/ledger.model");
const { getGroupById } = require("../models/accountGroup.model");
const SubGroup = require("../models/accountSubGroup.model");
const db = require("../config/db");
const whatsappService = require("../services/whatsapp.service");
const companyConfig = require("../config/company");
const { formatMobileForWhatsapp } = require("../utils/helper"); 
const axios = require("axios");

// console.log(companyConfig, "company bank details")

const isValidBoolean = (value) => { return value === 0 || value === 1; };

const INTEREST_SLAB_TYPES = ["debit", "credit", "security"];
const FIRM_TYPES = ["proprietor", "partner", "private_limited", "limited"];

// GST: trim + uppercase, empty -> null
const normalizeGst = (v) => {
  const s = (v ?? "").toString().trim().toUpperCase();
  return s === "" ? null : s;
};

// Mobile: keep digits only, empty -> null
const normalizeContact = (v) => {
  const s = (v ?? "").toString().replace(/\D/g, "");
  return s === "" ? null : s;
};

// Returns an error message string, or null if both values are unique
const checkLedgerUniqueness = async (conn, { gst_no, contact }, excludeLedgerId = null) => {
  if (gst_no) {
    const dup = await findLedgerByGstNo(conn, gst_no, excludeLedgerId);
    if (dup) return `GST number already exists in ledger "${dup.ledger_name}"`;
  }
  if (contact) {
    const dup = await findLedgerByContact(conn, contact, excludeLedgerId);
    if (dup) return `Mobile number already exists in ledger "${dup.ledger_name}"`;
  }
  return null;
};

// const normalizeInterestConfigs = (interest_configs = []) => {
//   return interest_configs.map((config, index) => ({
//     slab_no: config.slab_no ?? index + 1,
//     slab_type: config.slab_type || INTEREST_SLAB_TYPES[index] || null,
//     calculate_transaction_by_transaction: config.calculate_transaction_by_transaction ?? 0,
//     interest_based_on: config.interest_based_on ?? null,
//     amount_added: config.amount_added ?? 0,
//     amount_deducted: config.amount_deducted ?? 0,
//     rate: config.rate ?? 0,
//     rate_per: config.rate_per ?? null,
//     rate_on: config.rate_on ?? null,
//     applicability: config.applicability ?? null,
//     applicability_days: config.applicability_days ?? 0,
//     grace_period: config.grace_period ?? 0,
//     security_enabled: config.security_enabled ?? 0,
//     security_amount: config.security_amount ?? 0,
//   }));
// };

// ===============================
// CREATE LEDGER
// ===============================

const normalizeInterestConfigs = (interest_configs = []) => {
  return interest_configs.map((config, index) => {
    const security_enabled = config.security_enabled ?? 0;

    return {
      slab_no: config.slab_no ?? index + 1,
      slab_type: config.slab_type || INTEREST_SLAB_TYPES[index] || null,
      calculate_transaction_by_transaction: config.calculate_transaction_by_transaction ?? 0,
      interest_based_on: config.interest_based_on ?? null,
      amount_added: config.amount_added ?? 0,
      amount_deducted: config.amount_deducted ?? 0,
      rate: config.rate ?? 0,
      rate_per: config.rate_per ?? null,
      rate_on: config.rate_on ?? null,
      applicability: config.applicability ?? null,
      applicability_days: config.applicability_days ?? 0,
      grace_period: config.grace_period ?? 0,
      security_enabled,
      // FIX: never persist a security_amount when security is disabled,
      // regardless of what the frontend sends
      security_amount: security_enabled ? (config.security_amount ?? 0) : 0,
    };
  });
};

const createLedgerController = async (req, res) => {
  try {
    const { ledger_name, group_id, employee_under,
      opening_balance, balance_type, opening_date,
      mailing_name, location, country, state, pincode, pan_no, gst_no,
      maintain_bill_by_bill, default_credit_period, check_credit_days, credit_limit,
      inventory_values_affected, use_for_payroll, activate_interest_calculation, od_limit,
      bank_details, interest_configs, crm_details, geo } = req.body;

    // --- Validations ---

    if (!ledger_name || !ledger_name.trim()) {
      return res.status(400).json({
        success: false,
        message: "Ledger name is required",
      });
    }

    if (!group_id) {
      return res.status(400).json({
        success: false,
        message: "Group is required",
      });
    }

    const group = await getGroupById(group_id);

    if (!group) {
      return res.status(404).json({
        success: false,
        message: "Group not found",
      });
    }

    const existingLedger = await findLedgerByName(ledger_name.trim());

    if (existingLedger) {
      return res.status(400).json({
        success: false,
        message: "Ledger already exists",
      });
    }

    // NEW: GST number and mobile number must be unique across ledgers
    const normalizedGst = normalizeGst(gst_no);
    const normalizedContact = normalizeContact(crm_details?.contact);

    const uniqueError = await checkLedgerUniqueness(db, {
      gst_no: normalizedGst,
      contact: normalizedContact,
    });
    if (uniqueError) {
      return res.status(400).json({ success: false, message: uniqueError });
    }

    // NEW: optional sub-group; it must belong to the selected account group
    const { subGroupId, error: subGroupError } = await SubGroup.resolveForLedger(group_id, req.body.sub_group_id);
    if (subGroupError) {
      return res.status(400).json({ success: false, message: subGroupError });
    }

    // Boolean field validation
    const booleanFields = [
      maintain_bill_by_bill,
      check_credit_days,
      inventory_values_affected,
      use_for_payroll,
      activate_interest_calculation,
      bank_details?.cheque_book_enabled,
      bank_details?.cheque_printing_enabled,
      ...(interest_configs || []).flatMap((config) => [
        config?.calculate_transaction_by_transaction,
        config?.amount_added,
        config?.amount_deducted,
        config?.security_enabled,
      ]),
    ];

    for (const value of booleanFields) {
      if (value !== undefined && value !== null && !isValidBoolean(value)) {
        return res.status(400).json({
          success: false,
          message: "Boolean fields must contain only 0 or 1",
        });
      }
    }

    if (balance_type && !["Cr", "Dr"].includes(balance_type)) {
      return res.status(400).json({
        success: false,
        message: "Balance type must be either Cr or Dr",
      });
    }

    // CRM validation
    if (crm_details) {
      if (crm_details.firm_type && !FIRM_TYPES.includes(crm_details.firm_type)) {
        return res.status(400).json({
          success: false,
          message: `firm_type must be one of: ${FIRM_TYPES.join(", ")}`,
        });
      }

      if (
        crm_details.firm_gstn_type &&
        !["Composition", "Consumer", "Regular", "Unregistered"].includes(
          crm_details.firm_gstn_type
        )
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid firm_gstn_type value",
        });
      }
    }

    // --- Geography (validated before anything is created) ---
    const { geo: geoIds, error: geoError } = await resolveLedgerGeo(db, geo);
    if (geoError) {
      return res.status(400).json({ success: false, message: geoError });
    }

    // --- Create Ledger ---
    // FIX: ledgerId is now created FIRST before any sub-table inserts

    const ledgerId = await createLedger({
      ledger_name: ledger_name.trim(),
      group_id,
      employee_under: employee_under || null,
      opening_balance: opening_balance || 0,
      balance_type: balance_type || "Dr",
      opening_date: opening_date || null,
      mailing_name: mailing_name || null,
      location: location || null,
      country: country || null,
      state: state || null,
      pincode: pincode || null,
      ...geoIds,
      pan_no: pan_no || null,
      gst_no: normalizedGst, // CHANGED: normalized (trimmed, uppercase, empty -> null)
      maintain_bill_by_bill: maintain_bill_by_bill ?? 0,
      default_credit_period: default_credit_period || 0,
      check_credit_days: check_credit_days ?? 0,
      credit_limit: credit_limit || 0,
      inventory_values_affected: inventory_values_affected ?? 0,
      use_for_payroll: use_for_payroll ?? 0,
      activate_interest_calculation: activate_interest_calculation ?? 0,
      od_limit: od_limit || 0,
      created_by: req.user?.id || null,
    });

    if (subGroupId) {
      await SubGroup.setLedgerSubGroup(ledgerId, subGroupId);
    }

    // --- Bank Details ---

    if (bank_details) {
      await createLedgerBankDetails(ledgerId, {
        account_holder_name: bank_details.account_holder_name || null,
        account_number: bank_details.account_number || null,
        ifsc_code: bank_details.ifsc_code || null,
        bank_name: bank_details.bank_name || null,
        branch_name: bank_details.branch_name || null,
        cheque_book_enabled: bank_details.cheque_book_enabled ?? 0,
        cheque_printing_enabled: bank_details.cheque_printing_enabled ?? 0,
      });
    }

    // --- Interest Configs ---
    // FIX: removed the duplicate early block that used ledgerId before it existed.
    // FIX: now correctly passes an array of config objects (not a plain object).

    if (
      Array.isArray(interest_configs) &&
      interest_configs.length > 0 && activate_interest_calculation === 1
    ) {
      await createLedgerInterestConfigs( ledgerId, normalizeInterestConfigs(interest_configs) );
    }

    // --- CRM / Other Details ---

    if (crm_details) {
      await createLedgerOtherDetails(ledgerId, {
        customer_name: crm_details.customer_name || null,
        customer_dob: crm_details.customer_dob || null,
        firm_name: crm_details.firm_name || null,
        firm_type: crm_details.firm_type || null,
        firm_email: crm_details.firm_email || null,
        firm_since: crm_details.firm_since || null,
        firm_pan: crm_details.firm_pan || null,
        firm_aadhar: crm_details.firm_aadhar || null,
        firm_gstn_type: crm_details.firm_gstn_type || null,
        firm_annual_turnover: crm_details.firm_annual_turnover || null,
        expected_sale_per_year: crm_details.expected_sale_per_year || null,
        other_company_detail: crm_details.other_company_detail || null,
        address: crm_details.address || null,
        state: crm_details.state || null,
        district: crm_details.district || null,
        tehsil: crm_details.tehsil || null,
        pincode: crm_details.pincode || null,
        landmark: crm_details.landmark || null,
        branch: crm_details.branch || null,
        contact: normalizedContact, // CHANGED: normalized (digits only, empty -> null)
        responsible_person_name: crm_details.responsible_person_name || null,
        responsible_person_address: crm_details.responsible_person_address || null,
        responsible_person_contact: crm_details.responsible_person_contact || null,
        seed_licence_no: crm_details.seed_licence_no || null,
        fert_licence_no: crm_details.fert_licence_no || null,
        pest_licence_no: crm_details.pest_licence_no || null,
        transport_name: crm_details.transport_name || null,
        bank_name: crm_details.bank_name || null,
        bank_acc_number: crm_details.bank_acc_number || null,
        bank_ifsc: crm_details.bank_ifsc || null,
        bank_branch: crm_details.bank_branch || null,
        security_cheque_no1: crm_details.security_cheque_no1 || null,
        security_cheque_no2: crm_details.security_cheque_no2 || null,
      });
    }

    return res.status(201).json({
      success: true,
      message: "Ledger created successfully",
      ledger_id: ledgerId,
    });

  } catch (error) {
    // NEW: DB unique index hit (e.g. two requests at the same instant)
    if (error.code === "ER_DUP_ENTRY") {
      return res.status(400).json({
        success: false,
        message: "GST number or mobile number already exists",
      });
    }

    console.log("CREATE LEDGER ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
};


// ===============================
// GET LEDGERS
// ===============================

const getLedgers = async (req, res) => {
  try {
    let { page = 1, limit = 10, search = "", group_id, sub_group_id, state, activate_interest_calculation } = req.query;

    page = parseInt(page);
    limit = parseInt(limit);

    const offset = (page - 1) * limit;

    const filters = {
      search,
      group_id,
      sub_group_id,
      state,
      activate_interest_calculation,
    };

    const totalRecords = await getLedgerCountModel(filters);
    const rows = await getLedgersModel(filters, limit, offset);

    const formattedData = rows.map((row) => ({
      id: row.id,
      ledger_name: row.ledger_name,

      group: {
        id: row.group_id,
        name: row.group_name,
      },

      sub_group: row.sub_group_id ? { id: row.sub_group_id, name: row.sub_group_name } : null,

      basic_details: {
        employee_under: row.employee_under,
        opening_balance: Number(row.opening_balance || 0),
        balance_type: row.balance_type,
        opening_date: row.opening_date,
      },

      address_details: {
        mailing_name: row.mailing_name,
        location: row.location,
        country: row.country,
        state: row.state,
        pincode: row.pincode,
      },

      tax_details: {
        pan_no: row.pan_no,
        gst_no: row.gst_no,
      },

            geo: {
        state_id: row.state_id,
        district_id: row.district_id,
        tehsil_id: row.tehsil_id,
        village_id: row.village_id,
      },

      credit_details: {
        maintain_bill_by_bill: row.maintain_bill_by_bill,
        default_credit_period: row.default_credit_period,
        check_credit_days: row.check_credit_days,
        credit_limit: Number(row.credit_limit || 0),
      },

      payroll_and_inventory: {
        inventory_values_affected: row.inventory_values_affected,
        use_for_payroll: row.use_for_payroll,
        activate_interest_calculation: row.activate_interest_calculation,
        od_limit: Number(row.od_limit || 0),
      },

      bank_details: row.bank_detail_id
        ? {
          id: row.bank_detail_id,
          account_holder_name: row.account_holder_name,
          account_number: row.account_number,
          ifsc_code: row.ifsc_code,
          bank_name: row.bank_name,
          branch_name: row.branch_name,
          cheque_book_enabled: row.cheque_book_enabled,
          cheque_printing_enabled: row.cheque_printing_enabled,
        }
        : null,

      interest_configs: row.interest_configs
        ? typeof row.interest_configs === "string"
          ? JSON.parse(row.interest_configs)
          : row.interest_configs
        : [],

      crm_details: row.crm_detail_id
        ? {
          id: row.crm_detail_id,
          customer_name: row.customer_name,
          customer_dob: row.customer_dob,
          contact: row.contact,

          firm_details: {
            firm_name: row.firm_name,
            firm_type: row.firm_type,
            firm_email: row.firm_email,
            firm_since: row.firm_since,
            firm_pan: row.firm_pan,
            firm_aadhar: row.firm_aadhar,
            firm_gstn_type: row.firm_gstn_type,
            firm_annual_turnover: Number(row.firm_annual_turnover || 0),
            expected_sale_per_year: Number(row.expected_sale_per_year || 0),
            other_company_detail: row.other_company_detail,
          },

          address_details: {
            address: row.address,
            state: row.crm_state,
            district: row.district,
            tehsil: row.tehsil,
            pincode: row.crm_pincode,
            landmark: row.landmark,
            branch: row.branch,
          },

          contact: row.contact,

          responsible_person: {
            name: row.responsible_person_name,
            address: row.responsible_person_address,
            contact: row.responsible_person_contact,
          },

          licence_details: {
            seed_licence_no: row.seed_licence_no,
            fert_licence_no: row.fert_licence_no,
            pest_licence_no: row.pest_licence_no,
          },

          transport_name: row.transport_name,

          bank_details: {
            bank_name: row.crm_bank_name,
            bank_acc_number: row.bank_acc_number,
            bank_ifsc: row.bank_ifsc,
            bank_branch: row.bank_branch,
          },

          security_cheques: {
            cheque_1: row.security_cheque_no1,
            cheque_2: row.security_cheque_no2,
          },
        }
        : null,

      created_by: row.created_by,
      created_at: row.created_at,
      updated_at: row.updated_at,
    }));

    return res.status(200).json({
      success: true,
      pagination: {
        total_records: totalRecords,
        current_page: page,
        total_pages: Math.ceil(totalRecords / limit),
        per_page: limit,
      },
      data: formattedData,
    });

  } catch (error) {
    console.log("GET LEDGERS ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
};

const getLedgerByIdController = async (req, res) => {
  const connection = await db.getConnection();
  try {
    const { id } = req.params;

    const ledger = await getLedgerByIdModel(connection, id);

    if (!ledger) {
      return res.status(404).json({
        success: false,
        message: "Ledger not found",
      });
    }
    const currentBalance =
      await getCurrentLedgerBalance(connection, id);
    ledger.current_balance = Number(currentBalance.toFixed(2));
    // ledger.current_balance = currentBalance;


    return res.status(200).json({
      success: true,
      data: ledger,
    });

  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to fetch ledger",
      error: error.message,
    });
  } finally {
    connection.release();
  }
};


const updateLedgerController = async (req, res) => {
  // FIX: db is now imported at the top, so getConnection() works correctly
  const connection = await db.getConnection();

  try {
    await connection.beginTransaction();

    const { id } = req.params;
    // const { ledger, bank_details, interest_configs, other_details } = req.body;
    const { ledger, bank_details, interest_configs, other_details, geo } = req.body;

    const existingLedger = await getLedgerByIdModel(connection, id);

    if (!existingLedger) {
      await connection.rollback();
      return res.status(404).json({
        success: false,
        message: "Ledger not found",
      });
    }

    if (other_details?.firm_type && !FIRM_TYPES.includes(other_details.firm_type)) {
      await connection.rollback();
      return res.status(400).json({
        success: false,
        message: `firm_type must be one of: ${FIRM_TYPES.join(", ")}`,
      });
    }

    // NEW: GST number and mobile number must be unique across ledgers.
    // The ledger being edited is excluded, so saving without changing them still works.
    const newGst = ledger && ledger.gst_no !== undefined ? normalizeGst(ledger.gst_no) : null;
    const newContact = other_details && other_details.contact !== undefined ? normalizeContact(other_details.contact) : null;

    const uniqueError = await checkLedgerUniqueness(
      connection,
      { gst_no: newGst, contact: newContact },
      Number(id)
    );
    if (uniqueError) {
      await connection.rollback();
      return res.status(400).json({ success: false, message: uniqueError });
    }

    // NEW: store the normalized values
    if (ledger && ledger.gst_no !== undefined) {
      ledger.gst_no = normalizeGst(ledger.gst_no);
    }
    if (other_details && other_details.contact !== undefined) {
      other_details.contact = normalizeContact(other_details.contact);
    }

    // NEW: sub-group. The effective account group is the one being saved (or the current one).
    // sub_group_id given -> validated against that group; group changed without a sub-group
    // -> the old sub-group (which belongs to the old group) is cleared.
    const effectiveGroupId = ledger && ledger.group_id !== undefined ? ledger.group_id : existingLedger.group_id;
    const subGroupRaw = req.body.sub_group_id !== undefined
      ? req.body.sub_group_id
      : (ledger && ledger.sub_group_id !== undefined ? ledger.sub_group_id : undefined);
    let nextSubGroupId; // undefined = unchanged
    if (subGroupRaw !== undefined) {
      const { subGroupId, error: subGroupError } = await SubGroup.resolveForLedger(effectiveGroupId, subGroupRaw);
      if (subGroupError) {
        await connection.rollback();
        return res.status(400).json({ success: false, message: subGroupError });
      }
      nextSubGroupId = subGroupId;
    } else if (existingLedger.sub_group_id && Number(effectiveGroupId) !== Number(existingLedger.group_id)) {
      nextSubGroupId = null;
    }

    if (ledger) {
      await updateLedgerModel(connection, id, ledger);
    }
    if (nextSubGroupId !== undefined) {
      await connection.query(`UPDATE ledgers SET sub_group_id = ? WHERE id = ?`, [nextSubGroupId, id]);
    }
    // geo omitted -> unchanged | geo: null (or no ids) -> cleared | geo: {...} -> replaced
    if (geo !== undefined) {
      const { geo: geoIds, error: geoError } = await resolveLedgerGeo(connection, geo);
      if (geoError) {
        await connection.rollback();
        return res.status(400).json({ success: false, message: geoError });
      }
      await updateLedgerGeoModel(connection, id, geoIds);
    }
    if (bank_details) {
      await updateLedgerBankDetailsModel(connection, id, bank_details);
    }

    if (interest_configs && Array.isArray(interest_configs)) {
      await replaceLedgerInterestConfigsModel(
        connection,
        id,
        normalizeInterestConfigs(interest_configs)
      );
    }

    if (other_details) {
      await updateLedgerOtherDetailsModel(connection, id, other_details);
    }

    await connection.commit();

    return res.status(200).json({
      success: true,
      message: "Ledger updated successfully",
    });

  } catch (error) {
    await connection.rollback();

    // NEW: DB unique index hit (e.g. two requests at the same instant)
    if (error.code === "ER_DUP_ENTRY") {
      return res.status(400).json({
        success: false,
        message: "GST number or mobile number already exists",
      });
    }

    return res.status(500).json({
      success: false,
      message: "Failed to update ledger",
      error: error.message,
    });

  } finally {
    connection.release();
  }
};


// ===============================
// DELETE LEDGER
// ===============================

const deleteLedgerController = async (req, res) => {
  // FIX: db is now imported at the top, so getConnection() works correctly
  const connection = await db.getConnection();

  try {
    await connection.beginTransaction();

    const { id } = req.params;

    const ledger = await getLedgerByIdModel(connection, id);

    if (!ledger) {
      await connection.rollback();
      return res.status(404).json({
        success: false,
        message: "Ledger not found",
      });
    }

    await deleteLedgerModel(connection, id);

    await connection.commit();

    return res.status(200).json({
      success: true,
      message: "Ledger deleted successfully",
    });

  } catch (error) {
    await connection.rollback();
    return res.status(500).json({
      success: false,
      message: "Failed to delete ledger",
      error: error.message,
    });

  } finally {
    connection.release();
  }
};

const getLedgerDropdown = async (req, res) => {

  try {

    const { search = "" } = req.query;

    const rows = await getLedgerDropdownModel(search);

    const formattedData = rows.map((row) => ({
      id: row.id,
      ledger_name: row.ledger_name,

      group: {
        id: row.group_id,
        name: row.group_name,
      },
      emp_name: row.employee_name,
      employee_under: row.employee_under ?? null, // NEW: primary employee id
      additional_employee_count: Number(row.additional_employee_count) || 0, // NEW

      state: row.state,
      gst_no: row.gst_no,
    }));

    return res.status(200).json({
      success: true,
      total: formattedData.length,
      data: formattedData,
    });

  } catch (error) {

    console.log("GET LEDGER DROPDOWN ERROR:", error);

    return res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
};

const reassignLedgerEmployee = async (req, res) => {

  const connection = await db.getConnection();

  try {

    console.log("BODY:", req.body);

    const { ledger_id, employee_under, } = req.body;

    console.log("CONTROLLER ledger_id:", ledger_id);

    console.log("CONTROLLER employee_under:", employee_under);

    if (
      ledger_id === undefined ||
      ledger_id === null ||
      ledger_id === ""
    ) {
      return res.status(400).json({
        success: false,
        message: "ledger_id is required",
      });
    }

    const ledger = await getLedgerByIdModel(connection, Number(ledger_id));

    if (!ledger) {
      return res.status(404).json({
        success: false,
        message: "Ledger not found",
      });
    }

    await reassignLedgerEmployeeModel(ledger_id, employee_under);

    return res.status(200).json({
      success: true,
      message:
        "Ledger reassigned successfully",
    });

  } catch (error) {
    console.log(
      "Reassign Ledger Error:",
      error
    );

    return res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });

  } finally {
    connection.release();
  }
};


const getMyAssignedLedgers = async (req, res) => {
  try {
    const employeeId = req.user.id;
    const ledgers = await getMyAssignedLedgersModel(employeeId);

    return res.status(200).json({
      success: true,
      message: "Assigned ledgers fetched successfully",
      count: ledgers.length,
      data: ledgers,
    });
  } catch (error) {
    console.error("getMyAssignedLedgers Error:", error);

    return res.status(500).json({
      success: false,
      message:
        "Failed to fetch assigned ledgers",
      error: error.message,
    });
  }
};

const sendLedgerCreatedWhatsapp = async (req, res) => {
  try {
    const { ledgerId } = req.params;

    const ledger = await getLedgerWhatsappData(ledgerId);

    if (!ledger) {
      return res.status(404).json({ success: false, message: "Ledger not found" });
    }

    const mobile = formatMobileForWhatsapp(ledger.contact);

    if (!mobile || !ledger.customer_name) {
      return res.status(400).json({
        success: false,
        message: "Missing contact number or customer name for this ledger",
      });
    }

    const ledgerCode = `JSC-${ledger.id}`;

    const response = await whatsappService.sendTemplateMessage(
      mobile,
      "ledger_created",
      "en_US",
      [
        {
          type: "body",
          parameters: [
            { type: "text", text: ledger.customer_name },
            { type: "text", text: ledgerCode },
            { type: "text", text: ledger.ledger_name },
            { type: "text", text: companyConfig.bank.bankName },
            { type: "text", text: companyConfig.bank.accountName },
            { type: "text", text: companyConfig.bank.accountNumber },
            { type: "text", text: companyConfig.bank.ifscCode }
          ],
        },
      ]
    );

    return res.status(200).json({
      success: true,
      message: "WhatsApp notification sent",
      messageId: response.messages?.[0]?.id,
    });
  } catch (err) {
    console.error("Ledger WhatsApp Error:", err.response?.data || err.message);
    return res.status(500).json({ success: false, message: err.message });
  }
};

const IFSC_REGEX = /^[A-Z]{4}0[A-Z0-9]{6}$/;

const lookupIfsc = async (req, res) => {
  try {
    const ifsc = String(req.params.ifsc || "").trim().toUpperCase();

    if (!IFSC_REGEX.test(ifsc)) {
      return res.status(400).json({ success: false, message: "Invalid IFSC code" });
    }

    const { data } = await axios.get(`https://ifsc.razorpay.com/${ifsc}`, { timeout: 8000 });

    return res.status(200).json({
      success: true,
      data: {
        ifsc: data.IFSC,
        bank_name: data.BANK || null,
        branch_name: data.BRANCH || null,
        address: data.ADDRESS || null,
        city: data.CITY || null,
        district: data.DISTRICT || null,
        state: data.STATE || null,
      },
    });
  } catch (error) {
    if (error.response?.status === 404) {
      return res.status(404).json({ success: false, message: "IFSC not found" });
    }
    console.error("IFSC LOOKUP ERROR:", error.message);
    return res.status(502).json({ success: false, message: "Could not fetch bank details right now" });
  }
};

module.exports = {
  createLedgerController, getLedgers, getLedgerByIdController, updateLedgerController,
  deleteLedgerController, getLedgerDropdown, reassignLedgerEmployee, getMyAssignedLedgers, sendLedgerCreatedWhatsapp,
  lookupIfsc
};