// models/product-demo/demoResult.model.js
// Per-customer Result 1 (sowing/germination) -> Result 2 (crop growth,
// dynamic fields) -> Result 3 (final evaluation) -> customer COMPLETED,
// then demo COMPLETED once every active customer is done.
const db = require('../../config/db');
const { HttpError } = require('./httpError');
const m = require('./productDemo.model');       // canApproveDemo, log, notifyUsers, uploadResultPhotos
const cropModel = require('./crop.model');       // getCropGrowthForm
const tracking = require('./demoTracking.model');
// NEW (22 Dec 2026): results are recorded per customer PER PRODUCT (see demoProgress.model.js)
const progress = require('./demoProgress.model');

const MAX_RESULTS = 3;
const MAX_RESULT_PHOTOS = m.MAX_RESULT_PHOTOS;
const OUTCOMES = ['POSITIVE', 'NEUTRAL', 'NEGATIVE'];
const SOWING_METHODS = ['DRILLING', 'BROADCASTING', 'TRANSPLANTING', 'DIBBLING', 'OTHER'];
const IRRIGATION_TYPES = ['IRRIGATED', 'RAINFED'];
const SOIL_TYPES = ['LOAMY', 'SANDY', 'CLAY', 'BLACK_COTTON'];
const VIGOR_LEVELS = ['POOR', 'AVERAGE', 'GOOD', 'EXCELLENT'];
const DISEASE_LEVELS = ['NONE', 'MILD', 'MODERATE', 'SEVERE'];
const str = (v, max) => (v === undefined || v === null ? '' : String(v)).trim().slice(0, max) || null;
const FIELD_SET_FOR_STAGE = { 2: 2, 3: 2 };

// "Ramesh Kumar (ABC Agro)": person name plus shop / firm name when it differs
const partyLabel = (p) => {
  if (!p) return 'customer';
  const name = (p.name || '').trim();
  const firm = (p.firm_name || '').trim();
  if (name && firm && firm.toLowerCase() !== name.toLowerCase()) return `${name} (${firm})`;
  return name || firm || 'customer';
};

function optionalNumber(v, name, { min, max } = {}) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || (min !== undefined && n < min) || (max !== undefined && n > max)) {
    throw new HttpError(400, `Invalid ${name}`);
  }
  return n;
}

function optionalDate(v) {
  if (v === undefined || v === null || v === '') return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) {
    throw new HttpError(400, 'result_date must be in YYYY-MM-DD format');
  }
  return v;
}

const YES_NO_MAYBE = ['YES', 'NO', 'MAYBE'];

function optionalEnum(v, name, allowed) {
  if (v === undefined || v === null || v === '') return null;
  const val = String(v).toUpperCase();
  if (!allowed.includes(val)) throw new HttpError(400, `${name} must be one of ${allowed.join(', ')}`);
  return val;
}

// -------- access / lookups --------

async function loadDemoAndCustomer(conn, demoId, customerId, { forUpdate = false } = {}) {
  const [[demo]] = await conn.query(
    `SELECT * FROM demo_requests WHERE id = ? ${forUpdate ? 'FOR UPDATE' : ''}`,
    [demoId]
  );
  if (!demo) throw new HttpError(404, 'Demo request not found');

  const [[cust]] = await conn.query(
    `SELECT * FROM demo_request_customers
      WHERE id = ? AND demo_id = ? ${forUpdate ? 'FOR UPDATE' : ''}`,
    [customerId, demoId]
  );
  if (!cust) throw new HttpError(404, 'This customer is not part of this demo');
  if (cust.is_removed) throw new HttpError(400, 'This customer was removed from the demo and cannot receive results');

  return { demo, cust };
}

async function checkResultAccess(conn, user, demo) {
  const approver = await m.canApproveDemo(conn, user, demo);
  const involved = demo.created_by === user.id || demo.field_officer_id === user.id;
  if (!approver && !involved) throw new HttpError(403, 'Not allowed to work with this demo');
  return { approver, involved };
}

// -------- crop assignment (Part 19: chosen at result stage) --------
// CHANGED (22 Dec 2026): the crop belongs to ONE product (demo_request_items.result_crop_id) and
// is used only for that product's Result 2 / 3. demoItemId: the product; an older app does not
// send it, which is accepted only when the demo has one product.
async function setDemoCrop(demoId, cropId, user, demoItemId = null) {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const [[demo]] = await conn.query('SELECT * FROM demo_requests WHERE id = ? FOR UPDATE', [demoId]);
    if (!demo) throw new HttpError(404, 'Demo request not found');
    const { approver } = await checkResultAccess(conn, user, demo);

    const items = await progress.demoItems(conn, demoId);
    let item = null;
    if (demoItemId !== null && demoItemId !== undefined && demoItemId !== '') {
      item = items.find((i) => Number(i.id) === Number(demoItemId)) || null;
      if (!item) throw new HttpError(404, 'This product is not part of this demo');
    } else if (items.length === 1) {
      item = items[0];
    } else {
      throw new HttpError(409, 'This demo has several products, and each product has its own crop. Please update the app to the latest version.');
    }
    const label = item.item_name || `product ${item.id}`;

    if (item.result_crop_id && !approver) {
      throw new HttpError(400, `The crop of ${label} is already set. Ask an approver to change it.`);
    }
    const [[crop]] = await conn.query('SELECT id, crop_name FROM crops WHERE id = ? AND is_active = 1', [cropId]);
    if (!crop) throw new HttpError(400, 'Invalid or inactive crop');

    const [[{ cnt }]] = await conn.query(
      `SELECT COUNT(*) AS cnt
         FROM demo_result_growth_values v
         JOIN demo_results r ON r.id = v.demo_result_id
        WHERE r.demo_item_id = ?`,
      [item.id]
    );
    if (item.result_crop_id && Number(item.result_crop_id) !== Number(cropId) && Number(cnt) > 0) {
      throw new HttpError(400, `Growth values are already recorded for the crop of ${label}, so it cannot be changed`);
    }

    await conn.query('UPDATE demo_request_items SET result_crop_id = ? WHERE id = ? AND demo_id = ?', [cropId, item.id, demoId]);
    await progress.syncDemoCrop(conn, demoId);
    await m.log(conn, demoId, user.id, 'CROP_SET', `Crop of ${label} set to ${crop.crop_name}`);
    await conn.commit();
    return { demo_item_id: Number(item.id), crop_id: Number(cropId), crop_name: crop.crop_name };
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}

// -------- Result-2 form (Part 22 GET) --------

async function getFieldsForStage(cropId, stage) {
  let fields = await cropModel.getCropGrowthForm(cropId, { resultStage: stage });
  if (!fields.length && stage === 3) {
    fields = await cropModel.getCropGrowthForm(cropId, { resultStage: 2 });
  }
  return fields;
}

// CHANGED (22 Dec 2026): the form of ONE product (demoItemId; see progress.resolveProduct), with
// that product's crop and that product's saved values
async function getStageForm(demoId, customerId, user, stage, demoItemId = null) {
  const { demo } = await loadDemoAndCustomer(db, demoId, customerId);
  await checkResultAccess(db, user, demo);
  const { product } = await progress.resolveProduct(db, demoId, customerId, demoItemId);
  const base = {
    demo_item_id: product.demo_item_id,
    item_name: product.item_name,
    customer_results_count: product.results_count,
  };

  if (!product.crop_id) {
    return { ...base, crop_required: true, crop: null, fields: [], saved_values: [] };
  }
  const crop = { id: product.crop_id, crop_name: product.crop_name };
  const fields = await cropModel.getCropGrowthForm(product.crop_id, { resultStage: stage });

  const [[existingResult]] = await db.query(
    'SELECT id FROM demo_results WHERE demo_request_customer_id = ? AND demo_item_id = ? AND result_no = ?',
    [customerId, product.demo_item_id, stage]
  );
  let saved_values = [];
  if (existingResult) {
    const [vals] = await db.query(
      'SELECT crop_growth_field_mapping_id, field_value FROM demo_result_growth_values WHERE demo_result_id = ?',
      [existingResult.id]
    );
    saved_values = vals;
  }
  return { ...base, crop_required: false, crop, fields, saved_values };
}

async function getGrowthFieldsForm(demoId, customerId, user, demoItemId = null) {
  return getStageForm(demoId, customerId, user, 2, demoItemId);
}

async function getFinalEvaluationForm(demoId, customerId, user, demoItemId = null) {
  return getStageForm(demoId, customerId, user, 3, demoItemId);
}

// -------- validate + save dynamic growth values --------

async function validateAndPrepareGrowthValues(conn, cropId, growthValues, stage) {
  const fields = await cropModel.getCropGrowthForm(cropId, { resultStage: stage });
  // const fields = await getFieldsForStage(cropId, stage);
  const byMappingId = new Map(fields.map((f) => [f.mapping_id, f]));

  const submitted = Array.isArray(growthValues) ? growthValues : [];
  const seen = new Set();
  const prepared = [];

  for (const gv of submitted) {
    const mappingId = Number(gv.mapping_id);
    if (seen.has(mappingId)) throw new HttpError(400, `Duplicate value for field mapping ${mappingId}`);
    seen.add(mappingId);

    const field = byMappingId.get(mappingId);
    if (!field) throw new HttpError(400, `Field mapping ${mappingId} does not belong to this crop`);

    let raw = gv.value;
    if (raw === undefined || raw === null || raw === '') {
      if (field.is_required) throw new HttpError(400, `${field.field_name} is required`);
      continue; // skip empty optional fields
    }

    let stored;
    if (field.input_type === 'NUMBER') {
      const n = Number(raw);
      if (!Number.isFinite(n)) throw new HttpError(400, `${field.field_name} must be a number`);
      if (field.min_value !== null && n < field.min_value) throw new HttpError(400, `${field.field_name} must be >= ${field.min_value}`);
      if (field.max_value !== null && n > field.max_value) throw new HttpError(400, `${field.field_name} must be <= ${field.max_value}`);
      stored = field.decimal_places !== null ? n.toFixed(field.decimal_places) : String(n);
    } else if (field.input_type === 'BOOLEAN') {
      if (!['0', '1', 'true', 'false', 0, 1, true, false].includes(raw)) {
        throw new HttpError(400, `${field.field_name} must be true/false`);
      }
      stored = ['1', 'true', 1, true].includes(raw) ? '1' : '0';
    } else if (field.input_type === 'DATE') {
      stored = optionalDate(String(raw));
      if (!stored) throw new HttpError(400, `${field.field_name} must be a valid date`);
    } else if (field.input_type === 'DROPDOWN') {
      const valid = (field.options || []).some((o) => o.option_value === String(raw));
      if (!valid) throw new HttpError(400, `${field.field_name}: invalid option`);
      stored = String(raw);
    } else {
      stored = String(raw).slice(0, 255);
    }

    prepared.push({ mapping_id: mappingId, field_value: stored });
  }

  const missingRequired = fields.filter((f) => f.is_required && !seen.has(f.mapping_id));
  if (missingRequired.length) {
    throw new HttpError(400, `Missing required field(s): ${missingRequired.map((f) => f.field_name).join(', ')}`);
  }

  return prepared;
}

// -------- add a result (resultNo = 1, 2 or 3) --------

async function addResultForCustomer({ demoId, customerId, resultNo, body, files, user }) {
  resultNo = Number(resultNo);
  if (![1, 2, 3].includes(resultNo)) throw new HttpError(400, 'result number must be 1, 2 or 3');

  const b = body || {};
  files = files || [];

  if (!OUTCOMES.includes(b.outcome)) throw new HttpError(400, `outcome must be one of ${OUTCOMES.join(', ')}`);
  if (files.length > MAX_RESULT_PHOTOS) throw new HttpError(400, `Maximum ${MAX_RESULT_PHOTOS} photos allowed per result`);
  if (files.some((f) => !(f.mimetype || '').startsWith('image/'))) throw new HttpError(400, 'Only image files are allowed as result photos');

  const resultDate = optionalDate(b.result_date);
  const germination = optionalNumber(b.germination_pct, 'germination_pct', { min: 0, max: 100 });
  const yieldValue = optionalNumber(b.yield_value, 'yield_value', { min: 0 });
  const yieldUnit = str(b.yield_unit, 20);
  const remarks = (b.remarks || '').trim() || null;

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();

    const { demo, cust } = await loadDemoAndCustomer(conn, demoId, customerId, { forUpdate: true });
    await checkResultAccess(conn, user, demo);

    if (!['APPROVED', 'IN_PROGRESS'].includes(demo.status)) {
      throw new HttpError(400, `Results can be added only after approval (current status: ${demo.status})`);
    }
    // CHANGED (22 Dec 2026): the order is checked per PRODUCT (b.demo_item_id; an older app that
    // does not send it is accepted only when the customer has one product)
    const { product } = await progress.resolveProduct(conn, demoId, customerId, b.demo_item_id, { cust });
    const label = progress.productLabel(product);
    if (product.results_count >= MAX_RESULTS) {
      throw new HttpError(400, `This customer already has all ${MAX_RESULTS} results for ${label}`);
    }
    if (resultNo !== product.results_count + 1) {
      throw new HttpError(400, `Results must be submitted in order — next expected result for ${label} is ${product.results_count + 1}`);
    }

    // ---- dynamic crop fields (Result 2 and 3): the crop of THIS product ----
    let growthPrepared = [];
    let cropIdForResult = product.crop_id;
    if (resultNo === 2 || resultNo === 3) {
      if (!cropIdForResult) {
        // the product's stock item has no crop: the employee chooses it, for this product only
        if (!b.crop_id) throw new HttpError(400, `Select the crop of ${label} before submitting Result ${resultNo}`);
        const [[crop]] = await conn.query('SELECT id FROM crops WHERE id = ? AND is_active = 1', [b.crop_id]);
        if (!crop) throw new HttpError(400, 'Invalid or inactive crop');
        await conn.query('UPDATE demo_request_items SET result_crop_id = ? WHERE id = ? AND demo_id = ?', [crop.id, product.demo_item_id, demoId]);
        await progress.syncDemoCrop(conn, demoId);
        cropIdForResult = Number(crop.id);
      }
      let growthValues = b.growth_values;
      if (typeof growthValues === 'string') {
        try { growthValues = JSON.parse(growthValues); } catch { throw new HttpError(400, 'growth_values must be valid JSON'); }
      }
      growthPrepared = await validateAndPrepareGrowthValues(conn, cropIdForResult, growthValues, resultNo);
    }

    // ---- stage-specific columns ----
    let stageCols = {};
    if (resultNo === 1) {
      const sowingDate = optionalDate(b.sowing_date);
      if (!sowingDate) throw new HttpError(400, 'Sowing date is required');
      stageCols = {
        sowing_date: sowingDate,
        qty_used: optionalNumber(b.qty_used, 'qty_used', { min: 0 }),
        qty_used_unit: str(b.qty_used_unit, 20),
        sowing_method: optionalEnum(b.sowing_method, 'sowing_method', SOWING_METHODS),
        seed_treatment: str(b.seed_treatment, 100),
        field_area: optionalNumber(b.field_area, 'field_area', { min: 0 }),
        field_area_unit: str(b.field_area_unit, 20),
        irrigation_type: optionalEnum(b.irrigation_type, 'irrigation_type', IRRIGATION_TYPES),
        soil_type: optionalEnum(b.soil_type, 'soil_type', SOIL_TYPES),
        germination_pct: germination,
        plant_population: optionalNumber(b.plant_population, 'plant_population', { min: 0 }),
        plant_population_unit: str(b.plant_population_unit, 30),
        early_vigor: optionalEnum(b.early_vigor, 'early_vigor', VIGOR_LEVELS),
        disease_pest_level: optionalEnum(b.disease_pest_level, 'disease_pest_level', DISEASE_LEVELS),
        disease_pest_notes: str(b.disease_pest_notes, 255),
      };
    } else if (resultNo === 2) {
      // days after sowing: Result 1's sowing date, else the demo's planned sowing date

            const [[d]] = await conn.query(
        `SELECT DATEDIFF(COALESCE(?, CURDATE()),
                COALESCE((SELECT sowing_date FROM demo_results
                           WHERE demo_request_customer_id = ? AND demo_item_id = ? AND result_no = 1),
                         (SELECT sowing_date FROM demo_request_customers WHERE id = ?),
                         (SELECT sowing_date FROM demo_requests WHERE id = ?))) AS das`,
        [resultDate, customerId, product.demo_item_id, customerId, demoId]
      );
      if (d.das !== null && d.das < 0) {
        throw new HttpError(400, 'Observation date cannot be before the sowing date');
      }
      stageCols = {
        days_after_sowing: d.das,
        crop_stage: str(b.crop_stage, 50),
        crop_condition: optionalEnum(b.crop_condition, 'crop_condition', VIGOR_LEVELS),
      };
    } else {
      stageCols = {
        harvest_date: optionalDate(b.harvest_date),
        yield_value: yieldValue,
        yield_unit: yieldUnit,
        final_crop_condition: str(b.final_crop_condition, 50),
        harvested_area: optionalNumber(b.harvested_area, 'harvested_area', { min: 0 }),
        harvested_area_unit: str(b.harvested_area_unit, 20),
        total_production: optionalNumber(b.total_production, 'total_production', { min: 0 }),
        production_unit: str(b.production_unit, 20),
        satisfaction_rating: optionalNumber(b.satisfaction_rating, 'satisfaction_rating', { min: 1, max: 5 }),
        would_use_again: optionalEnum(b.would_use_again, 'would_use_again', YES_NO_MAYBE),
        would_recommend: optionalEnum(b.would_recommend, 'would_recommend', YES_NO_MAYBE),
        purchase_intention: optionalEnum(b.purchase_intention, 'purchase_intention', YES_NO_MAYBE),
        expected_next_qty: optionalNumber(b.expected_next_qty, 'expected_next_qty', { min: 0 }),
        expected_next_unit: str(b.expected_next_unit, 20),
        customer_feedback: (b.customer_feedback || '').trim() || null,
      };
    }

     const trackToLink = await tracking.resolveTrackForResult(conn, {
      demoId, customerId, resultNo, user, trackId: b.track_id, demoItemId: product.demo_item_id,
    });

    const photos = await m.uploadResultPhotos(files);


    const cols = {
      demo_id: demoId,
      demo_request_customer_id: customerId,
      demo_item_id: product.demo_item_id, // NEW (22 Dec 2026)
      crop_id: cropIdForResult || null,    // NEW (22 Dec 2026): the crop this result was recorded with
      result_no: resultNo,
      outcome: b.outcome,
      remarks,
      photos: JSON.stringify(photos),
      created_by: user.id,
      ...stageCols,
    };
    const names = Object.keys(cols); // fixed names from this file, never from user input
    const [ins] = await conn.query(
      `INSERT INTO demo_results (result_date, ${names.join(', ')})
       VALUES (COALESCE(?, CURDATE()), ${names.map(() => '?').join(', ')})`,
      [resultDate, ...names.map((k) => cols[k])]
    );
    const resultId = ins.insertId;

    if ((resultNo === 2 || resultNo === 3) && growthPrepared.length) {
      const values = growthPrepared.map((g) => [resultId, g.mapping_id, g.field_value]);
      await conn.query(
        'INSERT INTO demo_result_growth_values (demo_result_id, crop_growth_field_mapping_id, field_value) VALUES ?',
        [values]
      );
    }
        if (trackToLink) await tracking.attachTrackToResult(conn, trackToLink, resultId);

    // CHANGED (22 Dec 2026): progress per product, then the customer summary (COMPLETED only when
    // every product the customer received has all results)
    const prog = await progress.refreshCustomerProgress(conn, demoId, customerId);
    const newCustomerStatus = prog.result_status;
    const productStatus = progress.statusFor(resultNo);

    const [[{ total, done }]] = await conn.query(
      `SELECT COUNT(*) AS total, SUM(result_status = 'COMPLETED') AS done
         FROM demo_request_customers WHERE demo_id = ? AND is_removed = 0`,
      [demoId]
    );
    let newDemoStatus = demo.status;
    if (Number(done) > 0 && Number(done) === Number(total)) newDemoStatus = 'COMPLETED';
    else if (demo.status === 'APPROVED') newDemoStatus = 'IN_PROGRESS';
    if (newDemoStatus !== demo.status) {
      await conn.query('UPDATE demo_requests SET status = ? WHERE id = ?', [newDemoStatus, demoId]);
    }

    await m.log(
      conn, demoId, user.id, 'RESULT_ADDED',
      `Customer #${customerId}, ${label}: result ${resultNo} of ${MAX_RESULTS} (${b.outcome})`
    );

    const approverIds = await m.getApproverIds(conn, user.id);

    // customer name for the notification text (instead of the internal row id)
    const [[party]] = await conn.query(
      'SELECT name, firm_name FROM customers WHERE id = ?',
      [cust.party_id]
    );
    const customerLabel = partyLabel(party);

    await conn.commit();

    const notifyIds = [...approverIds, demo.created_by, demo.field_officer_id].filter((id) => id && id !== user.id);
    m.notifyUsers(notifyIds, {
      demoId,
      type: 'DEMO_RESULT',
      title: `Demo result ${resultNo} of ${MAX_RESULTS}`,
      message: `${demo.demo_no}: ${customerLabel} · ${label} — ${b.outcome}${newDemoStatus === 'COMPLETED' ? ' (demo closed)' : ''}`,
    }).catch((e) => console.error('[demo notify]', e));

    return {
      result_id: resultId,
      result_no: resultNo,
      demo_item_id: product.demo_item_id,
      item_name: product.item_name,
      product_status: productStatus,
      customer_results_count: prog.results_count,
      customer_status: newCustomerStatus,
      demo_status: newDemoStatus,
      photo_count: photos.length,
    };
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}

// -------- context for the result forms --------
// CHANGED (22 Dec 2026): the context of ONE product (demoItemId; see progress.resolveProduct).
// `product`, `allocated_qty`, `crop`, `results_count` and `sowing_date` are that product's;
// `products` lists every product of the demo with this customer's quantity and progress.
async function getResultContext(demoId, customerId, user, demoItemId = null) {
  const { demo, cust } = await loadDemoAndCustomer(db, demoId, customerId);
  await checkResultAccess(db, user, demo);
  const { product: p, products } = await progress.resolveProduct(db, demoId, customerId, demoItemId, { cust });

  const [[party]] = await db.query('SELECT name, firm_name FROM customers WHERE id = ?', [cust.party_id]);

     const [[d]] = await db.query(
    `SELECT DATE_FORMAT(COALESCE(c.sowing_date, r.sowing_date), '%Y-%m-%d') AS sowing_date,
            COALESCE(c.land_area, r.land_area) AS land_area,
            COALESCE(c.land_unit, r.land_unit) AS land_unit,
            COALESCE(c.soil_type, r.soil_type) AS soil_type,
            COALESCE(c.irrigation_type, r.irrigation_type) AS irrigation_type,
            COALESCE(c.village, r.village) AS village,
            COALESCE(c.district, r.district) AS district,
            DATE_FORMAT(COALESCE(c.expected_result_date, r.expected_result_date), '%Y-%m-%d') AS expected_result_date
       FROM demo_request_customers c
       JOIN demo_requests r ON r.id = c.demo_id
      WHERE c.id = ?`,
    [customerId]
  );
  const [[r1]] = await db.query(
    `SELECT DATE_FORMAT(sowing_date, '%Y-%m-%d') AS sowing_date
       FROM demo_results WHERE demo_request_customer_id = ? AND demo_item_id = ? AND result_no = 1`,
    [customerId, p.demo_item_id]
  );

  return {
    demo_no: demo.demo_no,
    customer_name: party ? party.name : null,
    party_type: cust.party_type,
    demo_item_id: p.demo_item_id,
    product: { demo_item_id: p.demo_item_id, item_name: p.item_name, qty: p.qty, unit: p.unit },
    products,
    // this product's quantity for this customer (the customer total when it has only one product)
    allocated_qty: p.allocated_qty !== null ? p.allocated_qty : cust.allocated_qty,
        sowing_date: (r1 && r1.sowing_date) || (d && d.sowing_date) || null,
    defaults: d,
    crop: p.crop_id ? { id: p.crop_id, crop_name: p.crop_name } : null,
    crop_required: !p.crop_id,
    results_count: p.results_count,
    next_result_no: p.next_result_no,
    result_status: p.result_status,
    customer_results_count: cust.results_count,
    customer_result_status: cust.result_status,
  };
}

// -------- read results for one customer --------

const parsePhotos = (v) => {
  if (!v) return [];
  if (typeof v === 'string') { try { return JSON.parse(v); } catch { return []; } }
  return v;
};

async function attachExtras(row) {
  const photos = parsePhotos(row.photos);
  const photo_urls = await Promise.all(photos.map((p) => m.signPathSafe ? m.signPathSafe(p) : null));
  let growth_values = [];
  // if (row.result_no === 2) {
  if ([2, 3].includes(row.result_no)) {
    const [vals] = await db.query(
      `SELECT v.field_value, fm.field_id, f.field_code, f.field_name, f.input_type, fm.unit_override, f.default_unit
         FROM demo_result_growth_values v
         JOIN crop_growth_field_mapping fm ON fm.id = v.crop_growth_field_mapping_id
         JOIN crop_growth_fields f ON f.id = fm.field_id
        WHERE v.demo_result_id = ?
        ORDER BY fm.display_order ASC`,
      [row.id]
    );
    growth_values = vals.map((v) => ({ ...v, unit: v.unit_override || v.default_unit }));
  }
  return { ...row, photos, photo_urls, growth_values };
}

// CHANGED (22 Dec 2026): every result carries its product and crop; demoItemId limits the list to
// one product (an older app sends none and gets all of the customer's results, as before)
async function getResultsForCustomer(demoId, customerId, user, demoItemId = null) {
  const { demo } = await loadDemoAndCustomer(db, demoId, customerId);
  await checkResultAccess(db, user, demo);

  const where = ['r.demo_request_customer_id = ?'];
  const vals = [customerId];
  if (demoItemId !== null && demoItemId !== undefined && demoItemId !== '') {
    const [[it]] = await db.query('SELECT id FROM demo_request_items WHERE id = ? AND demo_id = ?', [demoItemId, demoId]);
    if (!it) throw new HttpError(404, 'This product is not part of this demo');
    where.push('r.demo_item_id = ?');
    vals.push(Number(demoItemId));
  }
  const [rows] = await db.query(
    `SELECT r.*, u.name AS submitted_by_name, i.item_name, rc.crop_name AS result_crop_name
       FROM demo_results r
       LEFT JOIN users u ON u.id = r.created_by
       LEFT JOIN demo_request_items i ON i.id = r.demo_item_id
       LEFT JOIN crops rc ON rc.id = r.crop_id
      WHERE ${where.join(' AND ')}
      ORDER BY r.demo_item_id, r.result_no`,
    vals
  );
  return Promise.all(rows.map(attachExtras));
}

// All active customers of a demo with their result progress (for the
// admin/employee "who still needs a result" view).
async function listDemoCustomersWithProgress(demoId, user) {
  const [[demo]] = await db.query('SELECT * FROM demo_requests WHERE id = ?', [demoId]);
  if (!demo) throw new HttpError(404, 'Demo request not found');
  await checkResultAccess(db, user, demo);

  const [rows] = await db.query(
    `SELECT dc.id, dc.party_type, dc.party_id, dc.is_primary, dc.parent_customer_id,
            dc.allocated_qty, dc.results_count, dc.result_status,
            dc.village, dc.district, dc.land_area, dc.land_unit,
            dc.soil_type, dc.irrigation_type,
            DATE_FORMAT(dc.sowing_date, '%Y-%m-%d') AS sowing_date,
            DATE_FORMAT(dc.expected_result_date, '%Y-%m-%d') AS expected_result_date,
            c.name AS party_name, c.firm_name AS party_firm_name
       FROM demo_request_customers dc
       JOIN customers c ON c.id = dc.party_id
      WHERE dc.demo_id = ? AND dc.is_removed = 0
      ORDER BY dc.is_primary DESC, dc.id ASC`,
    [demoId]
  );
  // NEW (22 Dec 2026): each customer's products with their own progress (`applicable` = the
  // products the customer received, the ones the app shows result buttons for)
  const items = await progress.demoItems(db, demoId);
  for (const r of rows) {
    r.products = await progress.customerProducts(db, demoId, r.id, { items, cust: r });
    r.product_count = r.products.filter((p) => p.applicable).length;
  }
  return rows;
}
// Employee-facing: every (demo, customer) pair still awaiting a result,
// across all of this employee's approved/in-progress demos.
async function getMyPendingResultCustomers(userId, { search = '', page = 1, limit = 50 } = {}) {
  const lim = Math.min(Number(limit) || 50, 100);
  const off = (Math.max(Number(page), 1) - 1) * lim;
  const where = [
    "d.status IN ('APPROVED','IN_PROGRESS')",
    "dc.is_removed = 0",
    "dc.result_status != 'COMPLETED'",
    '(d.created_by = ? OR d.field_officer_id = ?)',
  ];
  const vals = [userId, userId];
  if (search) {
    where.push('(d.demo_no LIKE ? OR c.name LIKE ?)');
    vals.push(`%${search}%`, `%${search}%`);
  }
  const [rows] = await db.query(
    `SELECT dc.id AS demo_customer_id, dc.party_type, dc.results_count, dc.results_count + 1 AS next_result_no,
            c.name AS party_name, c.firm_name AS party_firm_name,
            d.id AS demo_id, d.demo_no, d.demo_type, d.village, d.district, d.approved_at, d.followup_reminder_date
       FROM demo_request_customers dc
       JOIN demo_requests d ON d.id = dc.demo_id
       JOIN customers c ON c.id = dc.party_id
      WHERE ${where.join(' AND ')}
      ORDER BY (d.followup_reminder_date IS NULL), d.followup_reminder_date ASC, d.approved_at DESC
      LIMIT ? OFFSET ?`,
    [...vals, lim, off]
  );
  return rows;
}

module.exports = {
  HttpError, MAX_RESULTS, MAX_RESULT_PHOTOS,
  setDemoCrop, getGrowthFieldsForm, addResultForCustomer, getStageForm,
  getResultsForCustomer, listDemoCustomersWithProgress, getMyPendingResultCustomers, getFinalEvaluationForm, getResultContext
};



// async function addResultForCustomer({ demoId, customerId, resultNo, body, files, user }) {
//   resultNo = Number(resultNo);
//   if (![1, 2, 3].includes(resultNo)) throw new HttpError(400, 'result number must be 1, 2 or 3');

//   const b = body || {};
//   files = files || [];

//   if (!OUTCOMES.includes(b.outcome)) throw new HttpError(400, `outcome must be one of ${OUTCOMES.join(', ')}`);
//   if (files.length > MAX_RESULT_PHOTOS) throw new HttpError(400, `Maximum ${MAX_RESULT_PHOTOS} photos allowed per result`);
//   if (files.some((f) => !(f.mimetype || '').startsWith('image/'))) throw new HttpError(400, 'Only image files are allowed as result photos');

//   const resultDate = optionalDate(b.result_date);
//   const germination = optionalNumber(b.germination_pct, 'germination_pct', { min: 0, max: 100 });
//   const yieldValue = optionalNumber(b.yield_value, 'yield_value', { min: 0 });
//   const yieldUnit = (b.yield_unit || '').trim() || null;
//   const remarks = (b.remarks || '').trim() || null;

//   const conn = await db.getConnection();
//   try {
//     await conn.beginTransaction();

//     const { demo, cust } = await loadDemoAndCustomer(conn, demoId, customerId, { forUpdate: true });
//     await checkResultAccess(conn, user, demo);

//     if (!['APPROVED', 'IN_PROGRESS'].includes(demo.status)) {
//       throw new HttpError(400, `Results can be added only after approval (current status: ${demo.status})`);
//     }
//     if (cust.results_count >= MAX_RESULTS) throw new HttpError(400, `This customer already has all ${MAX_RESULTS} results`);
//     if (resultNo !== cust.results_count + 1) {
//       throw new HttpError(400, `Results must be submitted in order — next expected result is ${cust.results_count + 1}`);
//     }

//     // Result 2: dynamic crop-growth fields
//     let growthPrepared = [];
//     let extraCols = {};

//     if (resultNo === 2 || resultNo === 3) {
//       let cropIdForResult = demo.crop_id;
//       if (!cropIdForResult) {
//         if (!b.crop_id) throw new HttpError(400, `Set a crop for this demo before submitting Result ${resultNo}`);
//         const [[crop]] = await conn.query('SELECT id FROM crops WHERE id = ? AND is_active = 1', [b.crop_id]);
//         if (!crop) throw new HttpError(400, 'Invalid or inactive crop');
//         await conn.query('UPDATE demo_requests SET crop_id = ? WHERE id = ?', [b.crop_id, demoId]);
//         cropIdForResult = Number(b.crop_id);
//       }
//       const growthValues = typeof b.growth_values === 'string' ? JSON.parse(b.growth_values) : b.growth_values;
//       growthPrepared = await validateAndPrepareGrowthValues(conn, cropIdForResult, growthValues, resultNo);
//     }

//     if (resultNo === 3) {
//       extraCols = {
//         harvest_date: optionalDate(b.harvest_date),
//         crop_stage: (b.crop_stage || '').trim().slice(0, 50) || null,
//         final_crop_condition: (b.final_crop_condition || '').trim().slice(0, 50) || null,
//         harvested_area: optionalNumber(b.harvested_area, 'harvested_area', { min: 0 }),
//         harvested_area_unit: (b.harvested_area_unit || '').trim().slice(0, 20) || null,
//         total_production: optionalNumber(b.total_production, 'total_production', { min: 0 }),
//         production_unit: (b.production_unit || '').trim().slice(0, 20) || null,
//         satisfaction_rating: optionalNumber(b.satisfaction_rating, 'satisfaction_rating', { min: 1, max: 5 }),
//         would_use_again: optionalEnum(b.would_use_again, 'would_use_again', YES_NO_MAYBE),
//         would_recommend: optionalEnum(b.would_recommend, 'would_recommend', YES_NO_MAYBE),
//         purchase_intention: optionalEnum(b.purchase_intention, 'purchase_intention', YES_NO_MAYBE),
//         expected_next_qty: optionalNumber(b.expected_next_qty, 'expected_next_qty', { min: 0 }),
//         expected_next_unit: (b.expected_next_unit || '').trim().slice(0, 20) || null,
//         customer_feedback: (b.customer_feedback || '').trim() || null,
//       };
//     }




//     const photos = await m.uploadResultPhotos(files);
//     const ec = extraCols;

//     const [ins] = await conn.query(
//       `INSERT INTO demo_results
//         (demo_id, demo_request_customer_id, result_no, result_date, outcome,
//          germination_pct, yield_value, yield_unit, remarks, photos,
//          harvest_date, crop_stage, final_crop_condition, harvested_area, harvested_area_unit,
//          total_production, production_unit, satisfaction_rating, would_use_again, would_recommend,
//          purchase_intention, expected_next_qty, expected_next_unit, customer_feedback,
//          created_by)
//        VALUES (?,?,?,COALESCE(?, CURDATE()),?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
//       [
//         demoId, customerId, resultNo, resultDate, b.outcome, germination, yieldValue, yieldUnit, remarks, JSON.stringify(photos),
//         ec.harvest_date ?? null, ec.crop_stage ?? null, ec.final_crop_condition ?? null,
//         ec.harvested_area ?? null, ec.harvested_area_unit ?? null,
//         ec.total_production ?? null, ec.production_unit ?? null,
//         ec.satisfaction_rating ?? null, ec.would_use_again ?? null, ec.would_recommend ?? null,
//         ec.purchase_intention ?? null, ec.expected_next_qty ?? null, ec.expected_next_unit ?? null,
//         ec.customer_feedback ?? null,
//         user.id,
//       ]
//     );
//     const resultId = ins.insertId;

//     if ((resultNo === 2 || resultNo === 3) && growthPrepared.length) {
//       const values = growthPrepared.map((g) => [resultId, g.mapping_id, g.field_value]);
//       await conn.query(
//         'INSERT INTO demo_result_growth_values (demo_result_id, crop_growth_field_mapping_id, field_value) VALUES ?',
//         [values]
//       );
//     }

//     const newCustomerStatus = resultNo >= MAX_RESULTS ? 'COMPLETED' : 'IN_PROGRESS';
//     await conn.query(
//       'UPDATE demo_request_customers SET results_count = ?, result_status = ? WHERE id = ?',
//       [resultNo, newCustomerStatus, customerId]
//     );

//     // demo-level status progression
//     const [[{ total, done }]] = await conn.query(
//       `SELECT COUNT(*) AS total, SUM(result_status = 'COMPLETED') AS done
//          FROM demo_request_customers WHERE demo_id = ? AND is_removed = 0`,
//       [demoId]
//     );
//     let newDemoStatus = demo.status;
//     if (Number(done) > 0 && Number(done) === Number(total)) {
//       newDemoStatus = 'COMPLETED';
//     } else if (demo.status === 'APPROVED') {
//       newDemoStatus = 'IN_PROGRESS';
//     }
//     if (newDemoStatus !== demo.status) {
//       await conn.query('UPDATE demo_requests SET status = ? WHERE id = ?', [newDemoStatus, demoId]);
//     }

//     await m.log(
//       conn, demoId, user.id, 'RESULT_ADDED',
//       `Customer #${customerId}: result ${resultNo} of ${MAX_RESULTS} (${b.outcome})`
//     );

//     const approverIds = await m.getApproverIds(conn, user.id);
//     await conn.commit();

//     const notifyIds = [...approverIds, demo.created_by, demo.field_officer_id].filter((id) => id && id !== user.id);
//     m.notifyUsers(notifyIds, {
//       demoId,
//       type: 'DEMO_RESULT',
//       title: `Demo result ${resultNo} of ${MAX_RESULTS}`,
//       message: `${demo.demo_no}: customer #${customerId} — ${b.outcome}${newDemoStatus === 'COMPLETED' ? ' (demo closed)' : ''}`,
//     }).catch((e) => console.error('[demo notify]', e));

//     return {
//       result_id: resultId,
//       result_no: resultNo,
//       customer_status: newCustomerStatus,
//       demo_status: newDemoStatus,
//       photo_count: photos.length,
//     };
//   } catch (e) {
//     await conn.rollback();
//     throw e;
//   } finally {
//     conn.release();
//   }
// }