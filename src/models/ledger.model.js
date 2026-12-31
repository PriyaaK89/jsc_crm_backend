const db = require("../config/db");
// NEW (Dec 2026): creation owner for the New Distributor count + reassign log
const { hasCreatedForColumn, logReassignments, fillCreatedForIfEmpty } = require("../utils/ledgerOwner");

// ===============================
// UNIQUENESS CHECKS
// ===============================

// excludeLedgerId is used on update so a ledger doesn't clash with itself
const findLedgerByGstNo = async (conn, gst_no, excludeLedgerId = null) => {
  const [rows] = await conn.query(
    `SELECT id, ledger_name FROM ledgers
     WHERE gst_no = ? AND (? IS NULL OR id <> ?)
     LIMIT 1`,
    [gst_no, excludeLedgerId, excludeLedgerId]
  );
  return rows[0] || null;
};

const findLedgerByContact = async (conn, contact, excludeLedgerId = null) => {
  const [rows] = await conn.query(
    `SELECT l.id, l.ledger_name
     FROM ledger_other_details lod
     INNER JOIN ledgers l ON l.id = lod.ledger_id
     WHERE lod.contact = ? AND (? IS NULL OR lod.ledger_id <> ?)
     LIMIT 1`,
    [contact, excludeLedgerId, excludeLedgerId]
  );
  return rows[0] || null;
};

const createLedger = async (ledgerData) => {
  const {
    ledger_name, group_id, employee_under,
    opening_balance, balance_type, opening_date,
    mailing_name, location, country, state, pincode,
    state_id, district_id, tehsil_id, village_id,
    pan_no, gst_no,
    maintain_bill_by_bill,
    default_credit_period,
    check_credit_days,
    credit_limit,
    inventory_values_affected, use_for_payroll,
    activate_interest_calculation,
    od_limit, created_by,
  } = ledgerData;

  // NEW (Dec 2026): created_for_employee_id = the employee the ledger is created for. It is
  // never changed by reassignment, so only this employee counts it as a New Distributor.
  // (Left out until sql/A1_new_distributor_owner.sql has added the column.)
  const withCreatedFor = await hasCreatedForColumn();

  const [result] = await db.query(
    ` INSERT INTO ledgers (
      ledger_name, group_id, employee_under,
      opening_balance, balance_type, opening_date,
      mailing_name, location, country, state, pincode,
      state_id, district_id, tehsil_id, village_id,
      pan_no, gst_no,
      maintain_bill_by_bill, default_credit_period, check_credit_days, credit_limit,
      inventory_values_affected, use_for_payroll,
      activate_interest_calculation,
      od_limit,
      created_by${withCreatedFor ? ", created_for_employee_id" : ""}
    )
    VALUES ( ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${withCreatedFor ? ", ?" : ""} ) `,
    [
      ledger_name, group_id, employee_under || null,
      opening_balance || 0, balance_type || "Dr", opening_date || null,
      mailing_name || null, location || null, country || null, state || null, pincode || null,
      state_id ?? null, district_id ?? null, tehsil_id ?? null, village_id ?? null,
      pan_no || null, gst_no || null,
      maintain_bill_by_bill || 0, default_credit_period || 0, check_credit_days || 0, credit_limit || 0,
      inventory_values_affected || 0, use_for_payroll || 0,
      activate_interest_calculation || 0,
      od_limit || 0, created_by || null,
      ...(withCreatedFor ? [employee_under || null] : []),
    ]
  );

  return result.insertId;
};

// const createLedger = async (ledgerData) => {
//   const {
//     ledger_name, group_id, employee_under,
//     opening_balance, balance_type, opening_date,
//     mailing_name, location, country, state, pincode, pan_no, gst_no,
//     maintain_bill_by_bill,
//     default_credit_period,
//     check_credit_days,
//     credit_limit,
//     inventory_values_affected, use_for_payroll,
//     activate_interest_calculation,
//     od_limit, created_by,
//   } = ledgerData;

//   const [result] = await db.query(
//     ` INSERT INTO ledgers (
//       ledger_name, group_id, employee_under,
//       opening_balance, balance_type, opening_date,
//       mailing_name, location, country, state, pincode,
//       pan_no, gst_no,
//       maintain_bill_by_bill, default_credit_period, check_credit_days, credit_limit,
//       inventory_values_affected, use_for_payroll,
//       activate_interest_calculation,
//       od_limit,
//       created_by
//     )
//     VALUES ( ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? ) `,
//     [
//       ledger_name, group_id, employee_under || null,
//       opening_balance || 0, balance_type || "Dr", opening_date || null,
//       mailing_name || null, location || null, country || null, state || null, pincode || null,
//       pan_no || null, gst_no || null,
//       maintain_bill_by_bill || 0, default_credit_period || 0, check_credit_days || 0, credit_limit || 0,
//       inventory_values_affected || 0, use_for_payroll || 0,
//       activate_interest_calculation || 0,
//       od_limit || 0, created_by || null,
//     ]
//   );

//   return result.insertId;
// };

const createLedgerBankDetails = async ( ledger_id, bankData ) => {

  const {
    account_holder_name, account_number, ifsc_code,
    bank_name, branch_name, cheque_book_enabled, cheque_printing_enabled, } = bankData;

  await db.query(
    `
    INSERT INTO ledger_bank_details (
      ledger_id,
      account_holder_name,
      account_number,
      ifsc_code,
      bank_name,
      branch_name,
      cheque_book_enabled,
      cheque_printing_enabled
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `,
    [
      ledger_id,
      account_holder_name || null,
      account_number || null,
      ifsc_code || null,
      bank_name || null,
      branch_name || null,
      cheque_book_enabled || 0,
      cheque_printing_enabled || 0,
    ]
  );
};

const createLedgerInterestConfigs = async ( ledger_id, interestConfigs ) => {

  if (!Array.isArray(interestConfigs) || interestConfigs.length === 0) {
    return;
  }

  for (const interestData of interestConfigs) {

    const {
      slab_no,
      slab_type,
      calculate_transaction_by_transaction,
      interest_based_on,
      amount_added,
      amount_deducted,
      rate,
      rate_per,
      rate_on,
      applicability,
      applicability_days,
      grace_period,
      security_enabled,
      security_amount,
    } = interestData;

    await db.query(
      `
      INSERT INTO ledger_interest_config (
        ledger_id,
        slab_no,
        slab_type,
        calculate_transaction_by_transaction,
        interest_based_on,
        amount_added,
        amount_deducted,
        rate,
        rate_per,
        rate_on,
        applicability,
        applicability_days,
        grace_period,
        security_enabled,
        security_amount
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      [
        ledger_id,
        slab_no ?? 1,
        slab_type ?? null,
        calculate_transaction_by_transaction ?? 0,
        interest_based_on ?? null,
        amount_added ?? 0,
        amount_deducted ?? 0,
        rate ?? 0,
        rate_per ?? null,
        rate_on ?? null,
        applicability ?? null,
        applicability_days ?? 0,
        grace_period ?? 0,
        security_enabled ?? 0,
        security_amount ?? 0,
      ]
    );
  }
};

const createLedgerOtherDetails = async (ledger_id, crmData) => {
  const {
    customer_name, customer_dob,
    firm_name, firm_type, firm_email, firm_since,
    firm_pan, firm_aadhar, firm_gstn_type,
    firm_annual_turnover, expected_sale_per_year, other_company_detail,
    address, state, district, tehsil, pincode, landmark, branch,
    contact,
    responsible_person_name, responsible_person_address, responsible_person_contact,
    seed_licence_no, fert_licence_no, pest_licence_no,
    transport_name,
    bank_name, bank_acc_number, bank_ifsc, bank_branch,
    security_cheque_no1, security_cheque_no2,
  } = crmData;

  await db.query(
    `INSERT INTO ledger_other_details (
      ledger_id,
      customer_name, customer_dob,
      firm_name, firm_type, firm_email, firm_since,
      firm_pan, firm_aadhar, firm_gstn_type,
      firm_annual_turnover, expected_sale_per_year, other_company_detail,
      address, state, district, tehsil, pincode, landmark, branch,
      contact,
      responsible_person_name, responsible_person_address, responsible_person_contact,
      seed_licence_no, fert_licence_no, pest_licence_no,
      transport_name,
      bank_name, bank_acc_number, bank_ifsc, bank_branch,
      security_cheque_no1, security_cheque_no2
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    )`,
    [
      ledger_id,
      customer_name || null,
      customer_dob || null,
      firm_name || null,
      firm_type || null,
      firm_email || null,
      firm_since || null,
      firm_pan || null,
      firm_aadhar || null,
      firm_gstn_type || null,
      firm_annual_turnover || null,
      expected_sale_per_year || null,
      other_company_detail || null,
      address || null,
      state || null,
      district || null,
      tehsil || null,
      pincode || null,
      landmark || null,
      branch || null,
      contact || null,
      responsible_person_name || null,
      responsible_person_address || null,
      responsible_person_contact || null,
      seed_licence_no || null,
      fert_licence_no || null,
      pest_licence_no || null,
      transport_name || null,
      bank_name || null,
      bank_acc_number || null,
      bank_ifsc || null,
      bank_branch || null,
      security_cheque_no1 || null,
      security_cheque_no2 || null,
    ]
  );
};

const findLedgerByName = async (ledger_name) => {
  const [rows] = await db.query( ` SELECT * FROM ledgers WHERE ledger_name = ? `, [ledger_name] );
  return rows[0];
};

const getLedgersModel = async (filters, limit, offset) => {
  const { search, group_id, sub_group_id, state, activate_interest_calculation, ledger_status } = filters; // CHANGED (stock-ledger): + ledger_status

  let whereConditions = [];
  let queryParams = [];

  if (search && search.trim() !== "") {
    whereConditions.push(` (
        l.ledger_name LIKE ?
        OR l.mailing_name LIKE ?
        OR l.location LIKE ?
        OR l.gst_no LIKE ?
        OR l.pan_no LIKE ?
        OR lod.customer_name LIKE ?
        OR lod.firm_name LIKE ?
        OR lod.contact LIKE ?
      ) `);

    const searchValue = `%${search.trim()}%`;

    queryParams.push(
      searchValue,
      searchValue,
      searchValue,
      searchValue,
      searchValue,
      searchValue,
      searchValue,
      searchValue
    );
  }

  if (group_id) {
    whereConditions.push(`l.group_id = ?`);
    queryParams.push(group_id);
  }

  // NEW: ledger sub-group filter ("none" = ledgers without a sub-group)
  if (sub_group_id === "none") {
    whereConditions.push(`l.sub_group_id IS NULL`);
  } else if (sub_group_id) {
    whereConditions.push(`l.sub_group_id = ?`);
    queryParams.push(sub_group_id);
  }

  if (state) {
    whereConditions.push(`l.state = ?`);
    queryParams.push(state);
  }

  // NEW (stock-ledger): ACTIVE | DEACTIVATED | DEFAULTER | INACTIVE (= not active)
  if (ledger_status === "INACTIVE") {
    whereConditions.push(`l.ledger_status <> 'ACTIVE'`);
  } else if (["ACTIVE", "DEACTIVATED", "DEFAULTER"].includes(ledger_status)) {
    whereConditions.push(`l.ledger_status = ?`);
    queryParams.push(ledger_status);
  }

  if (
    activate_interest_calculation !== undefined &&
    activate_interest_calculation !== ""
  ) {
    whereConditions.push(`l.activate_interest_calculation = ?`);
    queryParams.push(Number(activate_interest_calculation));
  }

  const whereClause = whereConditions.length > 0 ? `WHERE ${whereConditions.join(" AND ")}` : "";

  const [rows] = await db.query(
    ` SELECT

      -- ==========================
      -- LEDGER DETAILS
      -- ==========================

      l.id,
      l.ledger_name,
      l.ledger_status, -- NEW (stock-ledger)
      l.ledger_status_remarks, -- NEW (stock-ledger)
      l.distributor_id, -- NEW (stock-ledger)
      l.group_id,
      ag.group_name,
      l.sub_group_id,
      sg.sub_group_name,

      l.employee_under,

      l.opening_balance,
      l.balance_type,
      l.opening_date,

      l.mailing_name,
      l.location,
      l.country,
      l.state,
      l.pincode, l.state_id, l.district_id, l.tehsil_id, l.village_id,

      l.pan_no,
      l.gst_no,

      l.maintain_bill_by_bill,
      l.default_credit_period,
      l.check_credit_days,
      l.credit_limit,

      l.inventory_values_affected,
      l.use_for_payroll,
      l.activate_interest_calculation,
      l.od_limit,

      l.created_by,
      l.created_at,
      l.updated_at,

      -- ==========================
      -- BANK DETAILS
      -- ==========================

      lbd.id AS bank_detail_id,
      lbd.account_holder_name,
      lbd.account_number,
      lbd.ifsc_code,
      lbd.bank_name,
      lbd.branch_name,
      lbd.cheque_book_enabled,
      lbd.cheque_printing_enabled,

      -- ==========================
      -- CRM DETAILS
      -- ==========================

      lod.id AS crm_detail_id,
      lod.customer_name,
      lod.customer_dob,
      lod.contact,

      lod.firm_name,
      lod.firm_type,
      lod.firm_email,
      lod.firm_since,
      lod.firm_pan,
      lod.firm_aadhar,
      lod.firm_gstn_type,
      lod.firm_annual_turnover,
      lod.expected_sale_per_year,
      lod.other_company_detail,

      lod.address,
      lod.state AS crm_state,
      lod.district,
      lod.tehsil,
      lod.pincode AS crm_pincode,
      lod.landmark,
      lod.branch,

      lod.contact,

      lod.responsible_person_name,
      lod.responsible_person_address,
      lod.responsible_person_contact,

      lod.seed_licence_no,
      lod.fert_licence_no,
      lod.pest_licence_no,

      lod.transport_name,

      lod.bank_name AS crm_bank_name,
      lod.bank_acc_number,
      lod.bank_ifsc,
      lod.bank_branch,

      lod.security_cheque_no1,
      lod.security_cheque_no2,

      -- ==========================
      -- INTEREST CONFIGS
      -- ==========================

      (
        SELECT COALESCE(
          JSON_ARRAYAGG(
            JSON_OBJECT(
              'interest_config_id', lic.id,
              'slab_no', lic.slab_no,
              'slab_type', lic.slab_type,
              'calculate_transaction_by_transaction', lic.calculate_transaction_by_transaction,
              'interest_based_on', lic.interest_based_on,
              'amount_added', lic.amount_added,
              'amount_deducted', lic.amount_deducted,
              'rate', lic.rate,
              'rate_per', lic.rate_per,
              'rate_on', lic.rate_on,
              'applicability', lic.applicability,
              'applicability_days', lic.applicability_days,
              'grace_period', lic.grace_period,
              'security_enabled', lic.security_enabled,
              'security_amount', lic.security_amount
            )
          ),
          JSON_ARRAY()
        )
        FROM ledger_interest_config lic WHERE lic.ledger_id = l.id
      ) AS interest_configs

    FROM ledgers l

    LEFT JOIN account_groups ag ON ag.id = l.group_id
    LEFT JOIN account_sub_groups sg ON sg.id = l.sub_group_id
    LEFT JOIN ledger_bank_details lbd ON lbd.ledger_id = l.id
    LEFT JOIN ledger_other_details lod ON lod.ledger_id = l.id

    ${whereClause}

    ORDER BY l.id DESC

    LIMIT ? OFFSET ? `,
    [...queryParams, limit, offset]
  );

  return rows;
};
const getLedgerCountModel = async (filters) => {

  const { search, group_id, sub_group_id, state, activate_interest_calculation, ledger_status } = filters; // CHANGED (stock-ledger): + ledger_status

  let whereConditions = [];
  let queryParams = [];

  if (search && search.trim() !== "") {
    whereConditions.push(` ( l.ledger_name LIKE ? OR lod.customer_name LIKE ? OR lod.firm_name LIKE ? ) `);
    const searchValue = `%${search.trim()}%`;
    queryParams.push(searchValue, searchValue, searchValue);
  }

  if (group_id) {
    whereConditions.push(`l.group_id = ?`);
    queryParams.push(group_id);
  }

  // NEW: ledger sub-group filter ("none" = ledgers without a sub-group)
  if (sub_group_id === "none") {
    whereConditions.push(`l.sub_group_id IS NULL`);
  } else if (sub_group_id) {
    whereConditions.push(`l.sub_group_id = ?`);
    queryParams.push(sub_group_id);
  }

  if (state) {
    whereConditions.push(`l.state = ?`);
    queryParams.push(state);
  }

  // NEW (stock-ledger): ACTIVE | DEACTIVATED | DEFAULTER | INACTIVE (= not active)
  if (ledger_status === "INACTIVE") {
    whereConditions.push(`l.ledger_status <> 'ACTIVE'`);
  } else if (["ACTIVE", "DEACTIVATED", "DEFAULTER"].includes(ledger_status)) {
    whereConditions.push(`l.ledger_status = ?`);
    queryParams.push(ledger_status);
  }

  if (
    activate_interest_calculation !== undefined && activate_interest_calculation !== ""
  ) {
    whereConditions.push(`l.activate_interest_calculation = ?`);
    queryParams.push(Number(activate_interest_calculation));
  }

  const whereClause =
    whereConditions.length > 0
      ? `WHERE ${whereConditions.join(" AND ")}`
      : "";

  const [rows] = await db.query( ` SELECT COUNT(DISTINCT l.id) AS total FROM ledgers l
    LEFT JOIN ledger_other_details lod ON lod.ledger_id = l.id ${whereClause} `, queryParams
  );

  return rows[0].total;
};


// ===============================
// GET LEDGER BY ID
// ===============================

const getLedgerByIdModel = async (connection,id) => {

  const [ledgerRows] = await connection.query(
    `
    SELECT

      -- LEDGER
      l.id,
      l.ledger_name,
      l.group_id,
      ag.group_name,
      l.sub_group_id,
      sg.sub_group_name,
      l.employee_under,
      u.name AS employee_under_name,
      l.opening_balance,
      l.balance_type,
      l.opening_date,
      l.mailing_name,
      l.location,
      l.country,
      l.state,
      l.pincode,
       l.state_id,
      l.district_id,
      l.tehsil_id,
      l.village_id,
      gs.state_name AS geo_state_name,
      gd.district_name_english AS geo_district_name,
      gt.tehsil_name AS geo_tehsil_name,
      gv.village_name AS geo_village_name,
      l.pan_no,
      l.gst_no,
      l.maintain_bill_by_bill,
      l.default_credit_period,
      l.check_credit_days,
      l.credit_limit,
      l.inventory_values_affected,
      l.use_for_payroll,
      l.activate_interest_calculation,
      l.od_limit,
      l.created_by,
      l.created_at,
      l.updated_at,

      -- NEW (stock-ledger): status and onboarding link
      l.ledger_status,
      l.ledger_status_remarks,
      l.ledger_status_changed_at,
      l.distributor_id,
      l.distributor_linked_at,

      -- BANK DETAILS
      lbd.id AS bank_detail_id,
      lbd.account_holder_name,
      lbd.account_number,
      lbd.ifsc_code,
      lbd.bank_name,
      lbd.branch_name,
      lbd.cheque_book_enabled,
      lbd.cheque_printing_enabled,

      -- OTHER DETAILS
      lod.id AS other_detail_id,
      lod.customer_name,
      lod.customer_dob,
      lod.firm_name,
      lod.firm_type,
      lod.firm_email,
      lod.firm_since,
      lod.firm_pan,
      lod.firm_aadhar,
      lod.firm_gstn_type,
      lod.firm_annual_turnover,
      lod.expected_sale_per_year,
      lod.other_company_detail,
      lod.address,
      lod.state AS crm_state,
      lod.district,
      lod.tehsil,
      lod.pincode AS crm_pincode,
      lod.landmark,
      lod.branch,
      lod.contact,
      lod.responsible_person_name,
      lod.responsible_person_address,
      lod.responsible_person_contact,
      lod.seed_licence_no,
      lod.fert_licence_no,
      lod.pest_licence_no,
      lod.transport_name,
      lod.transport_name_2, -- NEW (stock-ledger)
      lod.bank_name AS crm_bank_name,
      lod.bank_acc_number,
      lod.bank_ifsc,
      lod.bank_branch,
      lod.security_cheque_no1,
      lod.security_cheque_no2,

      -- NEW (stock-ledger): Transport Name 1 = transport_name (unchanged), Transport Name 2
      lod.transport_name AS transport_name_1,
      lod.transport_name_2,
      lod.cheque_details_changed,
      lod.cheque_details_changed_at,
      lod.cheque_details_changed_remarks

    FROM ledgers l

    LEFT JOIN account_groups ag ON ag.id = l.group_id
    LEFT JOIN account_sub_groups sg ON sg.id = l.sub_group_id
    LEFT JOIN users u ON u.id = l.employee_under
    LEFT JOIN geo_states gs ON gs.id = l.state_id
    LEFT JOIN geo_districts gd ON gd.id = l.district_id
    LEFT JOIN geo_tehsils gt ON gt.id = l.tehsil_id
    LEFT JOIN geo_villages gv ON gv.id = l.village_id

    LEFT JOIN ledger_bank_details lbd ON lbd.ledger_id = l.id
    LEFT JOIN ledger_other_details lod ON lod.ledger_id = l.id

    WHERE l.id = ?
    `,
    [id]
  );

  if (ledgerRows.length === 0) {
    return null;
  }

  const [interestConfigs] = await connection.query(
    ` SELECT

      id AS interest_config_id, slab_no, slab_type,
      calculate_transaction_by_transaction, interest_based_on,
      amount_added, amount_deducted,
      rate, rate_per, rate_on,
      applicability, applicability_days, grace_period,
      security_enabled, security_amount

    FROM ledger_interest_config
    WHERE ledger_id = ?
    ORDER BY slab_no ASC `,
    [id]
  );

  return {
    ...ledgerRows[0],
    interest_configs: interestConfigs,
  };
};


// ===============================
// UPDATE LEDGER
// ===============================

// CHANGED (Dec 2026): optional meta { byUserId } — an owner change made here is written to
// ledger_reassign_log; created_for_employee_id is never touched.
const updateLedgerModel = async ( connection,  id, ledgerData, meta = {} ) => {
  const [[ownerBefore]] = await connection.query(`SELECT employee_under FROM ledgers WHERE id = ?`, [id]);

  const {
    ledger_name,
    group_id,
    employee_under,
    opening_balance,
    balance_type,
    opening_date,
    mailing_name,
    location,
    country,
    state,
    pincode,
    pan_no,
    gst_no,
    maintain_bill_by_bill,
    default_credit_period,
    check_credit_days,
    credit_limit,
    inventory_values_affected,
    use_for_payroll,
    activate_interest_calculation,
    od_limit,
  } = ledgerData;

  // FIX: was db.query — must use connection.query to run inside the transaction
  await connection.query(
    `
    UPDATE ledgers SET

      ledger_name = ?,
      group_id = ?,
      employee_under = ?,

      opening_balance = ?,
      balance_type = ?,
      opening_date = ?,

      mailing_name = ?,
      location = ?,
      country = ?,
      state = ?,
      pincode = ?,

      pan_no = ?,
      gst_no = ?,

      maintain_bill_by_bill = ?,
      default_credit_period = ?,
      check_credit_days = ?,
      credit_limit = ?,

      inventory_values_affected = ?,
      use_for_payroll = ?,
      activate_interest_calculation = ?,

      od_limit = ?

    WHERE id = ?
    `,
    [
      ledger_name,
      group_id,
      employee_under || null,

      opening_balance || 0,
      balance_type || "Dr",
      opening_date || null,

      mailing_name || null,
      location || null,
      country || null,
      state || null,
      pincode || null,

      pan_no || null,
      gst_no || null,

      maintain_bill_by_bill || 0,
      default_credit_period || 0,
      check_credit_days || 0,
      credit_limit || 0,

      inventory_values_affected || 0,
      use_for_payroll || 0,
      activate_interest_calculation || 0,

      od_limit || 0,

      id,
    ]
  );

    // keep pending bills' due dates in line with the new credit days
  await connection.query(
    `UPDATE sales_bill_references sbr
     INNER JOIN sales s ON s.id = sbr.sale_id
     SET sbr.due_date = DATE_ADD(s.sales_date, INTERVAL ? DAY)
     WHERE sbr.ledger_id = ?
       AND sbr.status IN ('PENDING', 'PARTIAL')`,
    [Number(default_credit_period || 0), id]
  );
  // NEW (Dec 2026): record an owner change made from the edit screen
  if (ownerBefore) {
    await logReassignments(connection, [{
      ledgerId: id,
      fromUserId: ownerBefore.employee_under,
      toUserId: ledgerData.employee_under || null,
    }], { byUserId: meta.byUserId || null, source: "EDIT" });
    await fillCreatedForIfEmpty(connection, id, ownerBefore.employee_under, ledgerData.employee_under || null);
  }
};

const updateLedgerBankDetailsModel = async (connection, ledger_id, bankData) => {
  const {
    account_holder_name, account_number, ifsc_code,
    bank_name, branch_name, cheque_book_enabled, cheque_printing_enabled,
  } = bankData;

  const [result] = await connection.query(
    `UPDATE ledger_bank_details SET
      account_holder_name = ?,
      account_number = ?,
      ifsc_code = ?,
      bank_name = ?,
      branch_name = ?,
      cheque_book_enabled = ?,
      cheque_printing_enabled = ?
    WHERE ledger_id = ?`,
    [
      account_holder_name || null,
      account_number || null,
      ifsc_code || null,
      bank_name || null,
      branch_name || null,
      cheque_book_enabled || 0,
      cheque_printing_enabled || 0,
      ledger_id,
    ]
  );

  // FIX: if creation never inserted a row for this ledger (bank section
  // wasn't filled/visible at create time), UPDATE matches 0 rows and
  // silently does nothing. Insert instead when that happens.
  if (result.affectedRows === 0) {
    await connection.query(
      `INSERT INTO ledger_bank_details (
        ledger_id, account_holder_name, account_number, ifsc_code,
        bank_name, branch_name, cheque_book_enabled, cheque_printing_enabled
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        ledger_id,
        account_holder_name || null,
        account_number || null,
        ifsc_code || null,
        bank_name || null,
        branch_name || null,
        cheque_book_enabled || 0,
        cheque_printing_enabled || 0,
      ]
    );
  }
};

const replaceLedgerInterestConfigsModel = async ( connection, ledger_id, interestConfigs ) => {

  await db.query( ` DELETE FROM ledger_interest_config WHERE ledger_id = ? `, [ledger_id] );

  for (const interestData of interestConfigs) {

    const {
      slab_no,
      slab_type,
      calculate_transaction_by_transaction,
      interest_based_on,
      amount_added,
      amount_deducted,
      rate,
      rate_per,
      rate_on,
      applicability,
      applicability_days,
      grace_period,
      security_enabled,
      security_amount,
    } = interestData;

    await connection.query(
      `
      INSERT INTO ledger_interest_config (
        ledger_id,
        slab_no,
        slab_type,

        calculate_transaction_by_transaction,
        interest_based_on,

        amount_added,
        amount_deducted,

        rate,
        rate_per,
        rate_on,

        applicability,
        applicability_days,
        grace_period,

        security_enabled,
        security_amount
      )
      VALUES (
        ?, ?, ?, ?, ?,
        ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?
      )
      `,
      [
        ledger_id,
        slab_no || 1,
        slab_type || null,

        calculate_transaction_by_transaction || 0,
        interest_based_on || null,

        amount_added || 0,
        amount_deducted || 0,

        rate || 0,
        rate_per || null,
        rate_on || null,

        applicability || null,
        applicability_days || 0,
        grace_period || 0,

        security_enabled || 0,
        security_amount || 0,
      ]
    );
  }
};

const updateLedgerOtherDetailsModel = async (connection, ledger_id, crmData) => {
  const {
    customer_name, customer_dob,
    firm_name, firm_type, firm_email, firm_since,
    firm_pan, firm_aadhar, firm_gstn_type,
    firm_annual_turnover, expected_sale_per_year, other_company_detail,
    address, state, district, tehsil, pincode, landmark, branch,
    contact,
    responsible_person_name, responsible_person_address, responsible_person_contact,
    seed_licence_no, fert_licence_no, pest_licence_no,
    transport_name,
    bank_name, bank_acc_number, bank_ifsc, bank_branch,
    security_cheque_no1, security_cheque_no2,
  } = crmData;

  const values = [
    customer_name || null,
    customer_dob || null,
    firm_name || null,
    firm_type || null,
    firm_email || null,
    firm_since || null,
    firm_pan || null,
    firm_aadhar || null,
    firm_gstn_type || null,
    firm_annual_turnover || null,
    expected_sale_per_year || null,
    other_company_detail || null,
    address || null,
    state || null,
    district || null,
    tehsil || null,
    pincode || null,
    landmark || null,
    branch || null,
    contact || null,
    responsible_person_name || null,
    responsible_person_address || null,
    responsible_person_contact || null,
    seed_licence_no || null,
    fert_licence_no || null,
    pest_licence_no || null,
    transport_name || null,
    bank_name || null,
    bank_acc_number || null,
    bank_ifsc || null,
    bank_branch || null,
    security_cheque_no1 || null,
    security_cheque_no2 || null,
  ];

  // NEW (stock-ledger): "transport_name_1" is accepted as another name for transport_name
  if (crmData.transport_name === undefined && crmData.transport_name_1 !== undefined) {
    values[26] = crmData.transport_name_1 || null;
  }

  // Does a row already exist for this ledger?
  const [existing] = await connection.query(
    `SELECT id FROM ledger_other_details WHERE ledger_id = ? LIMIT 1`,
    [ledger_id]
  );

  if (existing.length > 0) {
    // ---- UPDATE ----
    await connection.query(
      `UPDATE ledger_other_details SET
        customer_name = ?, customer_dob = ?,
        firm_name = ?, firm_type = ?, firm_email = ?, firm_since = ?,
        firm_pan = ?, firm_aadhar = ?, firm_gstn_type = ?,
        firm_annual_turnover = ?, expected_sale_per_year = ?, other_company_detail = ?,
        address = ?, state = ?, district = ?, tehsil = ?, pincode = ?, landmark = ?, branch = ?,
        contact = ?,
        responsible_person_name = ?, responsible_person_address = ?, responsible_person_contact = ?,
        seed_licence_no = ?, fert_licence_no = ?, pest_licence_no = ?,
        transport_name = ?,
        bank_name = ?, bank_acc_number = ?, bank_ifsc = ?, bank_branch = ?,
        security_cheque_no1 = ?, security_cheque_no2 = ?
      WHERE ledger_id = ?`,
      [...values, ledger_id]
    );
  } else {
    // ---- INSERT (row was never created for this ledger) ----
    await connection.query(
      `INSERT INTO ledger_other_details (
        customer_name, customer_dob,
        firm_name, firm_type, firm_email, firm_since,
        firm_pan, firm_aadhar, firm_gstn_type,
        firm_annual_turnover, expected_sale_per_year, other_company_detail,
        address, state, district, tehsil, pincode, landmark, branch,
        contact,
        responsible_person_name, responsible_person_address, responsible_person_contact,
        seed_licence_no, fert_licence_no, pest_licence_no,
        transport_name,
        bank_name, bank_acc_number, bank_ifsc, bank_branch,
        security_cheque_no1, security_cheque_no2,
        ledger_id
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      )`,
      [...values, ledger_id]
    );
  }

  // NEW (stock-ledger): Transport Name 2 — only written when sent, so older clients that do
  // not know the field never clear it
  if (crmData.transport_name_2 !== undefined) {
    await connection.query(
      `UPDATE ledger_other_details SET transport_name_2 = ? WHERE ledger_id = ?`,
      [crmData.transport_name_2 ? String(crmData.transport_name_2).trim() || null : null, ledger_id]
    );
  }
};


// ===============================
// DELETE LEDGER
// ===============================

// FIX: accepts connection so all deletes run inside the controller's transaction.
// Previously used db.query independently — if the final DELETE FROM ledgers
// failed, child rows would already be gone with no way to roll back.
const deleteLedgerModel = async (connection, id) => {
  await connection.query( `DELETE FROM ledger_bank_details WHERE ledger_id = ?`, [id] );
  await connection.query( `DELETE FROM ledger_interest_config WHERE ledger_id = ?`, [id] );
  await connection.query( `DELETE FROM ledger_other_details WHERE ledger_id = ?`, [id] );
  // NEW: the ledger's additional employees go with the ledger (same transaction)
  await connection.query( `DELETE FROM ledger_employee_assignments WHERE ledger_id = ?`, [id] );
  await connection.query( `DELETE FROM ledgers WHERE id = ?`, [id] );
};

const getLedgerDropdownModel = async (search = "") => {

  let whereCondition = "";
  let queryParams = [];

  if (search && search.trim() !== "") {

    whereCondition = `
      WHERE
        l.ledger_name LIKE ?
        OR l.mailing_name LIKE ?
        OR l.gst_no LIKE ?
        OR u.name LIKE ?
    `;

    const searchValue = `%${search.trim()}%`;

    queryParams.push(
      searchValue,
      searchValue,
      searchValue,
      searchValue
    );
  }

  const [rows] = await db.query(
    `
    SELECT
      l.id,
      l.ledger_name,
      l.ledger_status, -- NEW (stock-ledger)
      l.employee_under,

      COALESCE(u.name, '') AS employee_name,

      -- NEW: number of additional employees on the ledger
      (
        SELECT COUNT(*)
        FROM ledger_employee_assignments lea
        WHERE lea.ledger_id = l.id AND lea.is_active = 1
      ) AS additional_employee_count,

      l.group_id,
      ag.group_name,
      l.state,
      l.gst_no

    FROM ledgers l

    LEFT JOIN account_groups ag
    ON ag.id = l.group_id

    LEFT JOIN users u
    ON u.id = l.employee_under

    ${whereCondition}

    ORDER BY l.ledger_name ASC
    `,
    queryParams
  );

  return rows;
};

const reassignLedgerEmployeeModel = async (
  ledger_id,
  employee_under,
  meta = {} // NEW (Dec 2026): { byUserId } for ledger_reassign_log
) => {

  console.log("MODEL ledger_id:", ledger_id);
  console.log(
    "MODEL employee_under:",
    employee_under
  );

  const parsedLedgerId = Number(ledger_id);

  const parsedEmployeeUnder =
    employee_under !== undefined &&
    employee_under !== null &&
    employee_under !== ""
      ? Number(employee_under)
      : null;

  console.log(
    "parsedLedgerId:",
    parsedLedgerId
  );

  console.log(
    "parsedEmployeeUnder:",
    parsedEmployeeUnder
  );

  if (Number.isNaN(parsedLedgerId)) {
    throw new Error("Invalid ledger_id");
  }

  if (
    parsedEmployeeUnder !== null &&
    Number.isNaN(parsedEmployeeUnder)
  ) {
    throw new Error("Invalid employee_under");
  }

  // NEW (Dec 2026): previous owner, for ledger_reassign_log
  const [[ownerBefore]] = await db.query(`SELECT employee_under FROM ledgers WHERE id = ?`, [parsedLedgerId]);

  const [result] = await db.query(
    `
    UPDATE ledgers
    SET
      employee_under = ?,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
    `,
    [
      parsedEmployeeUnder,
      parsedLedgerId,
    ]
  );

  // NEW (Dec 2026): log the reassignment; created_for_employee_id stays with the creator
  if (ownerBefore) {
    await logReassignments(db, [{
      ledgerId: parsedLedgerId,
      fromUserId: ownerBefore.employee_under,
      toUserId: parsedEmployeeUnder,
    }], { byUserId: meta.byUserId || null, source: "REASSIGN" });
    await fillCreatedForIfEmpty(db, parsedLedgerId, ownerBefore.employee_under, parsedEmployeeUnder);
  }

  return result;
};

// models/ledgerModel.js

// const getCurrentLedgerBalance = async ( connection, ledgerId ) => {

//   const [[ledger]] = await connection.query( ` SELECT opening_balance, balance_type FROM ledgers WHERE id = ? `, [ledgerId] );

//   if (!ledger) return 0;
//   let balance = Number(ledger.opening_balance);

//   const [transactions] = await connection.query(
//     ` SELECT entry_type, amount FROM ledger_transactions WHERE ledger_id = ? AND is_cancelled = 0 `, [ledgerId]
//   );

//   for (const trx of transactions) {
//     if (trx.entry_type === "Dr") { balance += Number(trx.amount);
//     } else { balance -= Number(trx.amount); }
//   }

//   return balance;
// };

const getCurrentLedgerBalance = async (connection, ledgerId) => {
  const [[ledger]] = await connection.query(
    `SELECT opening_balance, balance_type FROM ledgers WHERE id = ?`,
    [ledgerId]
  );

  if (!ledger) return 0;

  // Apply sign based on balance_type: Dr = positive (they owe us),
  // Cr = negative (we owe them / they're in credit)
  let balance =
    ledger.balance_type === "Cr"
      ? -Number(ledger.opening_balance)
      : Number(ledger.opening_balance);

  const [transactions] = await connection.query(
    `SELECT entry_type, amount FROM ledger_transactions WHERE ledger_id = ? AND is_cancelled = 0`,
    [ledgerId]
  );

  for (const trx of transactions) {
    if (trx.entry_type === "Dr") {
      balance += Number(trx.amount);
    } else {
      balance -= Number(trx.amount);
    }
  }

  // Positive → Dr (customer owes this much)
  // Negative → Cr (customer has this much credit with us)
  return balance;
};

const getMyAssignedLedgersModel = async (employeeId) => {
  const [rows] = await db.query(
    ` SELECT
      l.id,
      l.ledger_name,
      l.ledger_status, -- NEW (stock-ledger)
      l.group_id,
      l.employee_under,
      l.opening_balance,
      l.balance_type,
      l.mailing_name,
      l.location,
      l.country,
      l.state,
      l.pincode,
      l.pan_no,
      l.gst_no,
      l.credit_limit,

      (
        SELECT lic.security_amount
        FROM ledger_interest_config lic
        WHERE lic.ledger_id = l.id AND lic.slab_type = 'security'
        LIMIT 1
      ) AS security_amount,
(
        SELECT lod.contact
        FROM ledger_other_details lod
        WHERE lod.ledger_id = l.id
        LIMIT 1
      ) AS contact,

      (
        SELECT lod.customer_name
        FROM ledger_other_details lod
        WHERE lod.ledger_id = l.id
        LIMIT 1
      ) AS contact_person,
      (
        SELECT lic.rate
        FROM ledger_interest_config lic
        WHERE lic.ledger_id = l.id AND lic.slab_type = 'debit'
        LIMIT 1
      ) AS debit_interest_rate,

      (
        SELECT lic.rate
        FROM ledger_interest_config lic
        WHERE lic.ledger_id = l.id AND lic.slab_type = 'credit'
        LIMIT 1
      ) AS credit_interest_rate,

      l.created_at,

      -- NEW: PRIMARY = ledgers.employee_under, ADDITIONAL = ledger_employee_assignments
      CASE WHEN l.employee_under = ? THEN 'PRIMARY' ELSE 'ADDITIONAL' END AS assignment_type
    FROM ledgers l
    WHERE l.employee_under = ?
       OR EXISTS (
         SELECT 1 FROM ledger_employee_assignments lea
         WHERE lea.ledger_id = l.id AND lea.user_id = ? AND lea.is_active = 1
       )
    ORDER BY l.ledger_name ASC
    `,
    [employeeId, employeeId, employeeId]
  );

  return rows;
};

// NEW (31 Dec 2026): Senior Managers — the ledgers (distributors and retailers) assigned to the user
// OR to anybody in his reporting team (users.reporting_under, every level below him), primary or
// additional employee. Same columns as getMyAssignedLedgersModel + who the ledger belongs to.
// assignment_type: PRIMARY / ADDITIONAL (his own) or TEAM (a team member's).
const getTeamAssignedLedgersModel = async (employeeId, teamUserIds) => {
  const ids = [...new Set([Number(employeeId), ...(teamUserIds || []).map(Number)])].filter((n) => n > 0);
  if (!ids.length) return [];
  const [rows] = await db.query(
    ` SELECT
      l.id,
      l.ledger_name,
      l.ledger_status, -- NEW (stock-ledger)
      l.group_id,
      l.employee_under,
      l.opening_balance,
      l.balance_type,
      l.mailing_name,
      l.location,
      l.country,
      l.state,
      l.pincode,
      l.pan_no,
      l.gst_no,
      l.credit_limit,

      (
        SELECT lic.security_amount
        FROM ledger_interest_config lic
        WHERE lic.ledger_id = l.id AND lic.slab_type = 'security'
        LIMIT 1
      ) AS security_amount,
(
        SELECT lod.contact
        FROM ledger_other_details lod
        WHERE lod.ledger_id = l.id
        LIMIT 1
      ) AS contact,

      (
        SELECT lod.customer_name
        FROM ledger_other_details lod
        WHERE lod.ledger_id = l.id
        LIMIT 1
      ) AS contact_person,
      (
        SELECT lic.rate
        FROM ledger_interest_config lic
        WHERE lic.ledger_id = l.id AND lic.slab_type = 'debit'
        LIMIT 1
      ) AS debit_interest_rate,

      (
        SELECT lic.rate
        FROM ledger_interest_config lic
        WHERE lic.ledger_id = l.id AND lic.slab_type = 'credit'
        LIMIT 1
      ) AS credit_interest_rate,

      l.created_at,

      -- NEW: PRIMARY = ledgers.employee_under, ADDITIONAL = ledger_employee_assignments
      CASE WHEN l.employee_under = ? THEN 'PRIMARY'
           WHEN EXISTS (SELECT 1 FROM ledger_employee_assignments lea0 WHERE lea0.ledger_id = l.id AND lea0.user_id = ? AND lea0.is_active = 1) THEN 'ADDITIONAL'
           ELSE 'TEAM' END AS assignment_type,
      l.employee_under AS assigned_employee_id,
      ue.name AS assigned_employee_name
    FROM ledgers l
    LEFT JOIN users ue ON ue.id = l.employee_under
    WHERE l.employee_under IN (?)
       OR EXISTS (
         SELECT 1 FROM ledger_employee_assignments lea
         WHERE lea.ledger_id = l.id AND lea.user_id IN (?) AND lea.is_active = 1
       )
    ORDER BY (l.employee_under = ?) DESC, ue.name ASC, l.ledger_name ASC
    `,
    [employeeId, employeeId, ids, ids, employeeId]
  );
  return rows;
};

const getLedgerWhatsappData = async (ledgerId) => {

    const [rows] = await db.query(
        `
        SELECT
            l.id,
            l.ledger_name,
            lo.customer_name,
            lo.contact

        FROM ledgers l

        LEFT JOIN ledger_other_details lo
            ON lo.ledger_id = l.id

        WHERE l.id = ?
        `,
        [ledgerId]
    );

    return rows[0];
};

const getLedgerContactById = async (ledger_id) => {
  const [rows] = await db.query(
    `SELECT contact FROM ledger_other_details WHERE ledger_id = ? LIMIT 1`,
    [ledger_id]
  );
  return rows[0]?.contact || null;
};

const getCurrentLedgerBalanceforMessage = async (connection, ledgerId) => {
  const [[ledger]] = await connection.query(
    `SELECT opening_balance, balance_type FROM ledgers WHERE id = ?`,
    [ledgerId]
  );

  if (!ledger) return 0;

  // Respect balance_type for the opening balance too — Dr adds, Cr subtracts
  let balance =
    ledger.balance_type === "Cr"
      ? -Number(ledger.opening_balance)
      : Number(ledger.opening_balance);

  const [transactions] = await connection.query(
    `SELECT entry_type, amount FROM ledger_transactions WHERE ledger_id = ? AND is_cancelled = 0`,
    [ledgerId]
  );

  for (const trx of transactions) {
    if (trx.entry_type === "Dr") {
      balance += Number(trx.amount);
    } else {
      balance -= Number(trx.amount);
    }
  }

  return balance;
};

// ===============================
// GEOGRAPHY (area mapping for collection targets)
// ===============================

const GEO_RESOLVE_SQL = {
  village: `SELECT v.id AS village_id, v.tehsil_id, t.district_id, d.state_id
            FROM geo_villages v
            INNER JOIN geo_tehsils t ON t.id = v.tehsil_id
            INNER JOIN geo_districts d ON d.id = t.district_id
            WHERE v.id = ?`,
  tehsil: `SELECT t.id AS tehsil_id, t.district_id, d.state_id
           FROM geo_tehsils t
           INNER JOIN geo_districts d ON d.id = t.district_id
           WHERE t.id = ?`,
  district: `SELECT d.id AS district_id, d.state_id
             FROM geo_districts d WHERE d.id = ?`,
  state: `SELECT s.id AS state_id FROM geo_states s WHERE s.id = ?`,
};

// Takes { state_id, district_id, tehsil_id, village_id } from the frontend, uses ONLY the
// most specific level that was sent, and derives all parents from the database.
// Returns { geo } or { error }. A missing/empty geo returns all-null IDs.
const resolveLedgerGeo = async (conn, geo) => {
  const empty = { state_id: null, district_id: null, tehsil_id: null, village_id: null };
  if (!geo || typeof geo !== "object") return { geo: empty };

  const toId = (v) => (v === undefined || v === null || v === "" ? null : Number(v));
  const given = {
    village: toId(geo.village_id),
    tehsil: toId(geo.tehsil_id),
    district: toId(geo.district_id),
    state: toId(geo.state_id),
  };

  if (Object.values(given).some((v) => v !== null && (!Number.isInteger(v) || v <= 0))) {
    return { error: "Invalid area id" };
  }

  const level = ["village", "tehsil", "district", "state"].find((l) => given[l] !== null);
  if (!level) return { geo: empty };

  const [rows] = await conn.query(GEO_RESOLVE_SQL[level], [given[level]]);
  if (!rows[0]) return { error: `Selected ${level} not found` };

  return { geo: { ...empty, ...rows[0] } };
};

const updateLedgerGeoModel = async (connection, ledger_id, geo) => {
  await connection.query(
    `UPDATE ledgers
     SET state_id = ?, district_id = ?, tehsil_id = ?, village_id = ?
     WHERE id = ?`,
    [geo.state_id, geo.district_id, geo.tehsil_id, geo.village_id, ledger_id]
  );
};

module.exports = { createLedger, createLedgerBankDetails, createLedgerInterestConfigs, createLedgerOtherDetails,
  findLedgerByName, getLedgersModel, getLedgerCountModel, getLedgerByIdModel, updateLedgerModel,
  updateLedgerBankDetailsModel, replaceLedgerInterestConfigsModel, updateLedgerOtherDetailsModel,
  deleteLedgerModel, getLedgerDropdownModel, reassignLedgerEmployeeModel, getCurrentLedgerBalance, getMyAssignedLedgersModel, getLedgerWhatsappData ,getLedgerContactById,
  getCurrentLedgerBalanceforMessage, resolveLedgerGeo, getTeamAssignedLedgersModel, // NEW (31 Dec 2026)
  updateLedgerGeoModel, findLedgerByGstNo ,findLedgerByContact  };