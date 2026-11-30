// Additional Discount (ADR): request workflow.
//
//   DRAFT --submit--> PENDING_RSM (RSM found in reporting_under chain)
//                 \-> PENDING_FINAL (no RSM: RSM stage recorded as SKIPPED)
//   PENDING_RSM  --RSM approve--> PENDING_FINAL   (recommendation only, nothing active yet)
//                --RSM reject---> REJECTED
//                --clarify------> CLARIFICATION (reply goes back to the RSM)
//   PENDING_FINAL --final approve (all / partial / modified / reduced qty)--> APPROVED | PARTIALLY_APPROVED
//                 --final reject--> REJECTED
//                 --clarify-------> CLARIFICATION (reply goes back to final approval)
//   any open state --cancel--> CANCELLED ; APPROVED / PARTIALLY_APPROVED --expiry job--> EXPIRED
//
// Every action: one transaction, the request row locked FOR UPDATE, the stage row updated
// only while PENDING (a second approver gets "already decided"), history + notifications
// written in the same transaction.
const db = require("../../config/db");
const H = require("../../controllers/business-plan/bpHelpers");
const M = require("../../models/additional-discount/adrRequest.model");
const S = require("../../models/additional-discount/adrSettings.model");
const A = require("./adrAccess");
const N = require("./adrNotify");
const C = require("./adrCalc");
const K = require("./adrConstants");
const OL = require("./adrOrderLink"); // NEW — real Sales Order link (crm9)

const { HttpError } = H;
const { STATUS, ITEM, NOTIFY, CODES } = K;

// ---------------------------------------------------------------- small helpers
const parseList = (v) => {
  if (Array.isArray(v)) return v;
  if (v === undefined || v === null || v === "") return [];
  if (typeof v === "string") {
    try {
      const x = JSON.parse(v);
      return Array.isArray(x) ? x : [];
    } catch (_) {
      throw new HttpError(400, "items must be a JSON list");
    }
  }
  return [];
};

const checkVersion = (request, body) => {
  if (body && body.version !== undefined && body.version !== null && body.version !== "" && Number(body.version) !== Number(request.version)) {
    throw new HttpError(409, `Request ${request.request_no} was changed by someone else. Please refresh and try again.`);
  }
};

const isOwner = (req, request) => Number(request.requested_by) === Number(req.user.id);

const txn = async (fn) => {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const out = await fn(conn);
    await conn.commit();
    return out;
  } catch (err) {
    await conn.rollback();
    if (err && err.code === "ER_DUP_ENTRY" && err.adrMessage) throw new HttpError(409, err.adrMessage, err.adrData);
    throw err;
  } finally {
    conn.release();
  }
};

const lockRequest = async (conn, id) => {
  const r = await M.getRequest(id, conn, { lock: true });
  if (!r) throw new HttpError(404, "Request not found");
  return r;
};

const valueText = (r) => C.fmtMoney(r.requested_discount_value);
const label = (r) => `${r.request_no} (${r.party_name || "party"})`;

// ---------------------------------------------------------------- lines (server maths)
// items: [{ stock_item_id, qty, discount_type, discount_value }]
const buildLines = async (items, settings, runner = db) => {
  const list = parseList(items);
  if (!list.length) throw new HttpError(400, "Add at least one product");
  if (list.length > K.MAX_ITEMS) throw new HttpError(400, `A request can have at most ${K.MAX_ITEMS} products`);
  const ids = list.map((x, k) => H.toId(x.stock_item_id, `Line ${k + 1}: product`));
  const dup = ids.find((id, k) => ids.indexOf(id) !== k);
  if (dup) throw new HttpError(400, "The same product is listed twice. Combine the quantity on one line.");
  const products = await M.productsByIds(ids, runner);
  return list.map((x, k) => {
    const lineLabel = `Line ${k + 1}`;
    const p = products.get(ids[k]);
    if (!p) throw new HttpError(400, `${lineLabel}: product not found`);
    if (!p.is_active) throw new HttpError(400, `${lineLabel}: ${p.item_name} is not active`);
    if (!(p.rate > 0)) throw new HttpError(400, `${lineLabel}: ${p.item_name} has no selling price (opening-stock rate)`);
    const qty = H.qty(x.qty, `${lineLabel}: quantity`, { required: true, positive: true });
    const type = H.oneOf(x.discount_type, `${lineLabel}: discount type`, ["PERCENT", "AMOUNT"], { "%": "PERCENT", PCT: "PERCENT", RS: "AMOUNT", INR: "AMOUNT", "₹": "AMOUNT", FIXED: "AMOUNT" });
    if (!type) throw new HttpError(400, `${lineLabel}: choose % or ₹ per unit`);
    const value = Number(x.discount_value);
    const regular = 0; // no regular discount source exists in the CRM (decision 1)
    const perUnit = C.discountPerUnit({ type, value, baseRate: p.rate, regular, maxPct: settings.max_discount_pct, label: `${lineLabel} (${p.item_name})` });
    const est = C.lineEstimate({ qty, baseRate: p.rate, regular, perUnit, gstPct: p.gst_percent });
    return {
      stock_item_id: p.id,
      item_name: p.item_name,
      unit_id: p.unit_id,
      unit_symbol: p.unit_symbol,
      requested_qty: qty,
      base_rate: C.r2(p.rate),
      regular_discount_per_unit: regular,
      gst_percent: C.r2(p.gst_percent),
      discount_type: type,
      requested_value: C.r4(value),
      requested_per_unit: perUnit,
      requested_amount: est.amount,
      est_final_rate: est.final_rate,
      est_taxable_value: est.taxable,
      est_gst_value: est.gst,
      gross_value: C.r2(qty * p.rate),
    };
  });
};

const totalsOf = (lines) => ({
  total_qty: C.r3(lines.reduce((s, l) => s + C.num(l.requested_qty), 0)),
  gross_value: C.r2(lines.reduce((s, l) => s + C.r2(C.num(l.requested_qty) * C.num(l.base_rate)), 0)),
  regular_discount_value: C.r2(lines.reduce((s, l) => s + C.r2(C.num(l.requested_qty) * C.num(l.regular_discount_per_unit)), 0)),
  requested_discount_value: C.r2(lines.reduce((s, l) => s + C.num(l.requested_amount), 0)),
});

// header fields from the body (information-only fields never change routing / amounts)
const readHeader = async (body, { forSubmit }) => {
  const reasonId = H.optId(body.reason_id, "reason");
  let reasonText = H.text(body.reason_text, "Reason", { max: 150 }) || null;
  if (reasonId) {
    const reason = await S.getReason(reasonId);
    if (!reason || !reason.is_active) throw new HttpError(400, "Choose a valid reason");
    if (reason.reason.toLowerCase() !== "other" || !reasonText) reasonText = reason.reason;
  }
  const justification = H.text(body.justification, "Justification", { max: 5000 }) || null;
  if (forSubmit) {
    if (!reasonId && !reasonText) throw new HttpError(400, "Choose the reason for the additional discount");
    if (!justification || justification.length < 10) throw new HttpError(400, "Write a justification (at least 10 characters)");
  }
  return {
    reason_id: reasonId,
    reason_text: reasonText,
    justification,
    order_link_type: H.oneOf(body.order_link_type, "Order link", K.ORDER_LINK_TYPES, { PRE: "PRE_ORDER", PREORDER: "PRE_ORDER", ORDER: "SALES_ORDER" }) || null,
    order_reference: H.text(body.order_reference, "Order reference", { max: 100 }) || null,
    payment_terms: H.oneOf(body.payment_terms, "Payment terms", K.PAYMENT_TERMS) || null,
    payment_note: H.text(body.payment_note, "Payment note", { max: 500 }) || null,
    competitor_name: H.text(body.competitor_name, "Competitor", { max: 150 }) || null,
    competitor_price: H.money(body.competitor_price, "Competitor price") ?? null,
    competitor_note: H.text(body.competitor_note, "Competitor note", { max: 500 }) || null,
  };
};

const submitFlag = (v) => v === true || v === 1 || v === "1" || v === "true";

// ---------------------------------------------------------------- routing on submit
// Sets the stage rows, status and notifications for a new round.
// startStage: "RSM" (normal submit / reply to an RSM question) or "FINAL" (reply to final)
const route = async (conn, request, { actorId, startStage, settings, event, remarks, isReply = false }) => {
  const round = Number(request.round_no) + 1;
  const from = request.status;
  let status;
  let stage;
  let rsmId = null;
  let rsmName = null;
  let skipped = false;

  if (startStage === "RSM") {
    const found = await A.findRsm(request.requested_by, settings.rsm_job_roles, conn);
    if (found.rsm) {
      rsmId = found.rsm.id;
      rsmName = found.rsm.name;
      status = STATUS.PENDING_RSM;
      stage = "RSM";
      await M.insertApproval(conn, { requestId: request.id, round, stage: "RSM", assignedUserId: rsmId });
    } else {
      skipped = true;
      status = STATUS.PENDING_FINAL;
      stage = "FINAL";
      await M.insertApproval(conn, { requestId: request.id, round, stage: "RSM", status: "SKIPPED", actedAs: "SYSTEM", remarks: found.reason });
      await M.insertApproval(conn, { requestId: request.id, round, stage: "FINAL" });
      await M.addHistory(conn, { requestId: request.id, round, event: "RSM_SKIPPED", from, to: status, actorRole: "SYSTEM", remarks: found.reason, data: { chain: found.chain } });
    }
  } else {
    status = STATUS.PENDING_FINAL;
    stage = "FINAL";
    rsmId = request.rsm_user_id || null;
    skipped = request.rsm_skipped;
    await M.insertApproval(conn, { requestId: request.id, round, stage: "FINAL" });
  }

  const fields = {
    status,
    current_stage: stage,
    round_no: round,
    clarification_stage: null,
  };
  if (startStage === "RSM") {
    fields.rsm_user_id = rsmId;
    fields.rsm_skipped = skipped ? 1 : 0;
  }
  await M.updateRequest(conn, request.id, fields);
  await conn.query(`UPDATE adr_requests SET submitted_at = COALESCE(submitted_at, NOW()) WHERE id = ?`, [request.id]);
  await M.addHistory(conn, { requestId: request.id, round, event, from, to: status, actorId, actorRole: "REQUESTER", remarks, data: { stage, rsm_user_id: rsmId, rsm_name: rsmName } });

  const fresh = await M.getRequest(request.id, conn);
  const who = fresh.requested_by_name || "An employee";
  if (stage === "RSM") {
    await N.notify(conn, [rsmId], {
      type: isReply ? NOTIFY.CLARIFICATION_REPLIED : NOTIFY.SUBMITTED,
      requestId: request.id,
      title: isReply ? "Clarification received" : "Additional discount approval",
      message:
        isReply
          ? `${who} replied on ${label(fresh)}: ${String(remarks || "").slice(0, 300)}`
          : `${who} requested an additional discount of ${valueText(fresh)} for ${fresh.party_name} (${fresh.request_no}). Your recommendation is required.`,
    });
  } else {
    const pool = await A.finalApproverIds(conn, [fresh.requested_by]);
    await N.notify(conn, pool, {
      type: isReply ? NOTIFY.CLARIFICATION_REPLIED : NOTIFY.FINAL_PENDING,
      requestId: request.id,
      title: isReply ? "Clarification received" : "Additional discount: final approval",
      message:
        isReply
          ? `${who} replied on ${label(fresh)}: ${String(remarks || "").slice(0, 300)}`
          : skipped
            ? `${who} requested an additional discount of ${valueText(fresh)} for ${fresh.party_name} (${fresh.request_no}). No RSM in the reporting line — sent directly for final approval.`
            : `${label(fresh)} is waiting for final approval.`,
    });
    if (skipped && !isReply) {
      await N.notify(conn, [fresh.requested_by], {
        type: NOTIFY.RSM_SKIPPED,
        requestId: request.id,
        title: "Sent for final approval",
        message: `${fresh.request_no}: no RSM was found in your reporting line, so it went directly to final approval.`,
      });
    }
  }
  return fresh;
};

// duplicate guard + attachment rule + routing, inside the caller's transaction
const submitInside = async (conn, request, { actorId, settings }) => {
  const items = await M.getItems(request.id, conn);
  if (!items.length) throw new HttpError(400, "Add at least one product before submitting");
  if (!request.reason_text) throw new HttpError(400, "Choose the reason for the additional discount");
  if (!request.justification || String(request.justification).trim().length < 10) throw new HttpError(400, "Write a justification (at least 10 characters)");
  if (settings.require_attachment && (await M.countAttachments(request.id, conn)) === 0) {
    throw new HttpError(400, "Attach at least one supporting document before submitting");
  }
  // NEW — a linked Sales Order must still be eligible at the moment of submit
  if (OL.LINKABLE_TYPES.includes(request.order_link_type)) {
    await OL.resolveLink(
      { linkType: request.order_link_type, approvalId: request.linked_approval_id, employeeId: request.requested_by, partyLedgerId: request.party_ledger_id },
      conn,
    );
  }
  const conflicts = await M.openConflicts(request.party_ledger_id, items.map((i) => i.stock_item_id), request.id, conn);
  if (conflicts.length) {
    const c = conflicts[0];
    throw new HttpError(409, `${c.item_name} for this party is already in approval on ${c.request_no}. Wait for that decision, or cancel it first.`, { conflicts });
  }
  try {
    await M.setOpenKeys(conn, request.id);
  } catch (err) {
    if (err && err.code === "ER_DUP_ENTRY") {
      const again = await M.openConflicts(request.party_ledger_id, items.map((i) => i.stock_item_id), request.id, conn);
      const c = again[0];
      throw new HttpError(409, c ? `${c.item_name} for this party was just submitted on ${c.request_no}.` : "One of these products for this party is already in approval.", { conflicts: again });
    }
    throw err;
  }
  return route(conn, request, { actorId, startStage: "RSM", settings, event: "SUBMITTED" });
};

// ---------------------------------------------------------------- create / edit / submit
const create = async (req, body) => {
  const acc = await A.access(req);
  if (!A.has(acc, CODES.CREATE)) throw new HttpError(403, "You do not have permission to create additional discount requests");
  const settings = await S.getSettings();
  const partyId = H.toId(body.party_ledger_id, "party");
  const party = await A.partyAllowed(req, partyId);
  if (!party.ok) throw new HttpError(400, party.reason);
  const doSubmit = submitFlag(body.submit);
  const header = await readHeader(body, { forSubmit: doSubmit });
  const lines = await buildLines(body.items, settings);
  // NEW — Sales Order / Existing Order: store the real approval id (validated)
  const link = await OL.resolveLink({
    linkType: header.order_link_type,
    approvalId: body.linked_approval_id,
    employeeId: req.user.id,
    partyLedgerId: partyId,
    reference: header.order_reference,
  });
  header.order_reference = link.order_reference;

  return txn(async (conn) => {
    const id = await M.insertRequest(conn, { ...header, requested_by: req.user.id, party_ledger_id: partyId }, settings.request_prefix);
    await M.replaceItems(conn, id, partyId, lines);
    await M.updateRequest(conn, id, { ...totalsOf(lines), ...(link.column ? { linked_approval_id: link.linked_approval_id } : {}) });
    await M.addHistory(conn, {
      requestId: id,
      round: 0,
      event: "CREATED",
      to: STATUS.DRAFT,
      actorId: req.user.id,
      actorRole: "REQUESTER",
      data: { totals: totalsOf(lines), items: lines.map((l) => ({ stock_item_id: l.stock_item_id, qty: l.requested_qty, type: l.discount_type, value: l.requested_value, per_unit: l.requested_per_unit })) },
    });
    let r = await M.getRequest(id, conn);
    if (doSubmit) r = await submitInside(conn, r, { actorId: req.user.id, settings });
    return r;
  });
};

const canEdit = (acc, req, r) => isOwner(req, r) && K.EDITABLE.includes(r.status) && (A.has(acc, CODES.CREATE) || A.has(acc, CODES.EDIT));

const update = async (req, id, body) => {
  const acc = await A.access(req);
  const settings = await S.getSettings();
  return txn(async (conn) => {
    const r = await lockRequest(conn, id);
    if (!isOwner(req, r)) throw new HttpError(403, "Only the employee who raised the request can edit it");
    if (!K.EDITABLE.includes(r.status)) throw new HttpError(409, `A request that is ${r.status_label} cannot be edited`);
    if (!A.has(acc, CODES.CREATE) && !A.has(acc, CODES.EDIT)) throw new HttpError(403, "You do not have permission to edit additional discount requests");
    checkVersion(r, body);

    let partyId = r.party_ledger_id;
    if (body.party_ledger_id !== undefined && Number(body.party_ledger_id) !== r.party_ledger_id) {
      if (r.status !== STATUS.DRAFT) throw new HttpError(400, "The party cannot be changed after submission");
      partyId = H.toId(body.party_ledger_id, "party");
      const party = await A.partyAllowed(req, partyId, conn);
      if (!party.ok) throw new HttpError(400, party.reason);
    }
    const header = await readHeader({ ...pickHeader(r), ...body }, { forSubmit: false });
    const before = { items: await M.getItems(id, conn), header: pickHeader(r) };
    const fields = { ...header, party_ledger_id: partyId };
    // NEW — order link: re-validated whenever the link type, the linked order or the party
    // changes; otherwise the stored link (and its order number) is kept as it is.
    const linkChanged =
      body.order_link_type !== undefined || body.linked_approval_id !== undefined || Number(partyId) !== Number(r.party_ledger_id);
    if (linkChanged) {
      const link = await OL.resolveLink(
        {
          linkType: header.order_link_type,
          approvalId: body.linked_approval_id !== undefined ? body.linked_approval_id : r.linked_approval_id,
          employeeId: r.requested_by,
          partyLedgerId: partyId,
          reference: header.order_reference,
        },
        conn,
      );
      fields.order_reference = link.order_reference;
      if (link.column) fields.linked_approval_id = link.linked_approval_id;
    } else if (OL.LINKABLE_TYPES.includes(r.order_link_type)) {
      fields.order_reference = r.order_reference;
    }
    if (body.items !== undefined) {
      const lines = await buildLines(body.items, settings, conn);
      await M.replaceItems(conn, id, partyId, lines);
      Object.assign(fields, totalsOf(lines));
      // in CLARIFICATION the request is still "in approval": keep the duplicate guard
      if (r.status === STATUS.CLARIFICATION) {
        try {
          await M.setOpenKeys(conn, id);
        } catch (err) {
          if (err && err.code === "ER_DUP_ENTRY") throw new HttpError(409, "One of these products for this party is already in approval on another request");
          throw err;
        }
      }
    }
    await M.updateRequest(conn, id, fields);
    const after = await M.getItems(id, conn);
    await M.addHistory(conn, {
      requestId: id,
      round: r.round_no,
      event: "UPDATED",
      from: r.status,
      to: r.status,
      actorId: req.user.id,
      actorRole: "REQUESTER",
      data: {
        before: { header: before.header, items: before.items.map(itemSummary) },
        after: { header: pickHeader({ ...r, ...fields }), items: after.map(itemSummary) },
      },
    });
    return M.getRequest(id, conn);
  });
};

const pickHeader = (r) => ({
  party_ledger_id: r.party_ledger_id,
  reason_id: r.reason_id,
  reason_text: r.reason_text,
  justification: r.justification,
  order_link_type: r.order_link_type,
  order_reference: r.order_reference,
  linked_approval_id: r.linked_approval_id === undefined ? null : r.linked_approval_id,
  payment_terms: r.payment_terms,
  payment_note: r.payment_note,
  competitor_name: r.competitor_name,
  competitor_price: r.competitor_price,
  competitor_note: r.competitor_note,
});

const itemSummary = (i) => ({
  stock_item_id: i.stock_item_id,
  item_name: i.item_name,
  qty: i.requested_qty,
  type: i.discount_type,
  value: i.requested_value,
  per_unit: i.requested_per_unit,
  amount: i.requested_amount,
});

const submit = async (req, id, body = {}) => {
  const acc = await A.access(req);
  const settings = await S.getSettings();
  return txn(async (conn) => {
    const r = await lockRequest(conn, id);
    if (!isOwner(req, r)) throw new HttpError(403, "Only the employee who raised the request can submit it");
    if (!A.has(acc, CODES.CREATE)) throw new HttpError(403, "You do not have permission to submit additional discount requests");
    if (r.status !== STATUS.DRAFT) throw new HttpError(409, `This request is already ${r.status_label}`);
    checkVersion(r, body);
    return submitInside(conn, r, { actorId: req.user.id, settings });
  });
};

// ---------------------------------------------------------------- clarification reply
// uploads: files already stored in MinIO by the controller [{ filePath, originalName, mimeType, sizeBytes }]
const reply = async (req, id, body = {}, uploads = []) => {
  const settings = await S.getSettings();
  const message = H.text(body.message, "Reply", { required: true, max: 1000 });
  return txn(async (conn) => {
    const r = await lockRequest(conn, id);
    if (!isOwner(req, r)) throw new HttpError(403, "Only the employee who raised the request can reply");
    if (r.status !== STATUS.CLARIFICATION) throw new HttpError(409, "This request is not waiting for a clarification");
    checkVersion(r, body);
    const historyId = await M.addHistory(conn, {
      requestId: id,
      round: r.round_no,
      event: "CLARIFICATION_REPLIED",
      from: r.status,
      to: r.status,
      actorId: req.user.id,
      actorRole: "REQUESTER",
      remarks: message,
      data: uploads.length ? { attachments: uploads.map((u) => u.originalName) } : undefined,
    });
    for (const u of uploads) {
      await M.insertAttachment(conn, { ...u, requestId: id, historyId, uploadedBy: req.user.id });
      await M.addHistory(conn, { requestId: id, round: r.round_no, event: "ATTACHMENT_ADDED", actorId: req.user.id, actorRole: "REQUESTER", remarks: u.originalName });
    }
    await N.clearActions(conn, id, [NOTIFY.CLARIFICATION]);
    const stage = r.clarification_stage === "FINAL" ? "FINAL" : "RSM";
    const fresh = await route(conn, r, { actorId: req.user.id, startStage: stage, settings, event: "RESUBMITTED", remarks: message, isReply: true });
    return fresh;
  });
};

// ---------------------------------------------------------------- RSM stage
// The actor must be the RSM currently found in the requester's reporting chain.
// If the chain changed since submit, the stage is re-assigned (or moves to final).
const ensureCurrentRsm = async (conn, r, settings, actorId) => {
  const found = await A.findRsm(r.requested_by, settings.rsm_job_roles, conn);
  const pending = await M.pendingApproval(conn, r.id, r.round_no, "RSM");
  if (!pending) throw new HttpError(409, "The RSM stage is already decided");
  if (!found.rsm) {
    await M.decideApproval(conn, pending.id, { status: "SKIPPED", actedBy: null, actedAs: "SYSTEM", remarks: `Re-routed: ${found.reason}` });
    await M.insertApproval(conn, { requestId: r.id, round: r.round_no, stage: "FINAL" });
    await M.updateRequest(conn, r.id, { status: STATUS.PENDING_FINAL, current_stage: "FINAL", rsm_skipped: 1 });
    await M.addHistory(conn, { requestId: r.id, round: r.round_no, event: "RSM_SKIPPED", from: r.status, to: STATUS.PENDING_FINAL, actorRole: "SYSTEM", remarks: `Re-routed: ${found.reason}` });
    await N.clearActions(conn, r.id, [NOTIFY.SUBMITTED]);
    await N.notify(conn, await A.finalApproverIds(conn, [r.requested_by]), {
      type: NOTIFY.FINAL_PENDING,
      requestId: r.id,
      title: "Additional discount: final approval",
      message: `${label(r)}: the reporting line no longer has an RSM, so it moved to final approval.`,
    });
    return { moved: true, actorIsRsm: false };
  }
  if (Number(found.rsm.id) !== Number(r.rsm_user_id)) {
    await M.reassignApproval(conn, pending.id, found.rsm.id);
    await M.updateRequest(conn, r.id, { rsm_user_id: found.rsm.id });
    await M.addHistory(conn, {
      requestId: r.id,
      round: r.round_no,
      event: "RSM_REASSIGNED",
      from: r.status,
      to: r.status,
      actorRole: "SYSTEM",
      remarks: `Reporting line changed: RSM is now ${found.rsm.name}`,
      data: { old_rsm_user_id: r.rsm_user_id, new_rsm_user_id: found.rsm.id },
    });
    await N.clearActions(conn, r.id, [NOTIFY.SUBMITTED]);
    await N.notify(conn, [found.rsm.id], {
      type: NOTIFY.SUBMITTED,
      requestId: r.id,
      title: "Additional discount approval",
      message: `${label(r)} is now waiting for your recommendation (reporting line changed).`,
    });
  }
  return { moved: false, actorIsRsm: Number(found.rsm.id) === Number(actorId), rsm: found.rsm, pending: { ...pending, assigned_user_id: found.rsm.id } };
};

// body: { action: APPROVE | REJECT | CLARIFY, remarks, version }
const rsmDecision = async (req, id, body = {}) => {
  const settings = await S.getSettings();
  const action = H.oneOf(body.action, "Action", ["APPROVE", "REJECT", "CLARIFY"], { RECOMMEND: "APPROVE", CLARIFICATION: "CLARIFY", RETURN: "CLARIFY" });
  if (!action) throw new HttpError(400, "Choose approve, reject or clarification");
  const remarks = H.text(body.remarks, "Remarks", { max: 1000 }) || null;
  if ((action === "REJECT" || action === "CLARIFY") && !remarks) {
    throw new HttpError(400, action === "REJECT" ? "Rejection remarks are mandatory" : "Write what needs clarification");
  }
  const out = await txn(async (conn) => {
    const r = await lockRequest(conn, id);
    if (r.status !== STATUS.PENDING_RSM) throw new HttpError(409, `This request is ${r.status_label}; the RSM stage is not open`);
    checkVersion(r, body);
    if (Number(r.requested_by) === Number(req.user.id)) throw new HttpError(403, "You cannot approve your own request");
    const chk = await ensureCurrentRsm(conn, r, settings, req.user.id);
    if (chk.moved) return { moved: true, request: await M.getRequest(id, conn) };
    if (!chk.actorIsRsm) throw new HttpError(403, `Only the RSM in the employee's reporting line (${chk.rsm.name}) can decide this stage`);

    const statusMap = { APPROVE: "APPROVED", REJECT: "REJECTED", CLARIFY: "CLARIFICATION" };
    const changed = await M.decideApproval(conn, chk.pending.id, { status: statusMap[action], actedBy: req.user.id, actedAs: "RSM", remarks });
    if (!changed) throw new HttpError(409, "This stage was already decided");
    await N.clearActions(conn, id, [NOTIFY.SUBMITTED, NOTIFY.CLARIFICATION_REPLIED]);
    const rsmName = chk.rsm.name;

    if (action === "APPROVE") {
      await M.insertApproval(conn, { requestId: id, round: r.round_no, stage: "FINAL" });
      await M.updateRequest(conn, id, { status: STATUS.PENDING_FINAL, current_stage: "FINAL" });
      await M.addHistory(conn, { requestId: id, round: r.round_no, event: "RSM_APPROVED", from: r.status, to: STATUS.PENDING_FINAL, actorId: req.user.id, actorRole: "RSM", remarks });
      await N.notify(conn, [r.requested_by], {
        type: NOTIFY.RSM_APPROVED,
        requestId: id,
        title: "Recommended by RSM",
        message: `${r.request_no} was recommended by ${rsmName}. It is now waiting for final approval (not active yet).`,
      });
      await N.notify(conn, await A.finalApproverIds(conn, [r.requested_by]), {
        type: NOTIFY.FINAL_PENDING,
        requestId: id,
        title: "Additional discount: final approval",
        message: `${r.requested_by_name} — ${label(r)}, ${valueText(r)}. Recommended by ${rsmName}${remarks ? `: ${remarks}` : ""}.`,
      });
    } else if (action === "REJECT") {
      await M.updateRequest(conn, id, { status: STATUS.REJECTED, current_stage: null, final_remarks: remarks });
      await M.clearOpenKeys(conn, id);
      await M.addHistory(conn, { requestId: id, round: r.round_no, event: "RSM_REJECTED", from: r.status, to: STATUS.REJECTED, actorId: req.user.id, actorRole: "RSM", remarks });
      await N.notify(conn, [r.requested_by], {
        type: NOTIFY.RSM_REJECTED,
        requestId: id,
        title: "Additional discount rejected",
        message: `${r.request_no} was rejected by ${rsmName}. Reason: ${remarks}`,
      });
    } else {
      await M.updateRequest(conn, id, { status: STATUS.CLARIFICATION, current_stage: null, clarification_stage: "RSM" });
      await M.addHistory(conn, { requestId: id, round: r.round_no, event: "CLARIFICATION_REQUESTED", from: r.status, to: STATUS.CLARIFICATION, actorId: req.user.id, actorRole: "RSM", remarks });
      await N.notify(conn, [r.requested_by], {
        type: NOTIFY.CLARIFICATION,
        requestId: id,
        title: "Clarification needed",
        message: `${rsmName} asked about ${r.request_no}: ${remarks}`,
      });
    }
    return { moved: false, request: await M.getRequest(id, conn) };
  });
  if (out.moved) {
    throw new HttpError(409, "The employee's reporting line no longer has an RSM, so this request moved to final approval", { request: out.request });
  }
  return out.request;
};

// ---------------------------------------------------------------- final stage
// body: { action: APPROVE | REJECT | CLARIFY, remarks, version,
//         items: [{ item_id, decision: APPROVE | MODIFY | REJECT, approved_qty, discount_type, discount_value, remarks }] }
const finalDecision = async (req, id, body = {}) => {
  const acc = await A.access(req);
  if (!A.canFinal(acc)) throw new HttpError(403, "Only Super Admin, Admin or a user with final approval permission can decide");
  const settings = await S.getSettings();
  let action = H.oneOf(body.action, "Action", ["APPROVE", "REJECT", "CLARIFY"], { CLARIFICATION: "CLARIFY", RETURN: "CLARIFY", PARTIAL: "APPROVE" });
  if (!action) throw new HttpError(400, "Choose approve, reject or clarification");
  const remarks = H.text(body.remarks, "Remarks", { max: 1000 }) || null;
  if (action === "REJECT" && !remarks) throw new HttpError(400, "Rejection remarks are mandatory");
  if (action === "CLARIFY" && !remarks) throw new HttpError(400, "Write what needs clarification");
  const decisions = parseList(body.items);
  const actedAs = A.finalActedAs(acc);

  return txn(async (conn) => {
    const r = await lockRequest(conn, id);
    if (r.status !== STATUS.PENDING_FINAL) {
      if (r.final_decided_by) throw new HttpError(409, `Already decided by ${r.final_decided_by_name || "another approver"} (${r.status_label})`);
      throw new HttpError(409, `This request is ${r.status_label}; it is not waiting for final approval`);
    }
    checkVersion(r, body);
    if (Number(r.requested_by) === Number(req.user.id)) throw new HttpError(403, "You cannot approve your own request");
    const pending = await M.pendingApproval(conn, id, r.round_no, "FINAL");
    if (!pending) throw new HttpError(409, "Final approval is already decided");
    const items = await M.getItems(id, conn, { lock: true });
    const decidedBy = (await A.loadNode(conn, req.user.id)) || {};

    if (action === "CLARIFY") {
      const changed = await M.decideApproval(conn, pending.id, { status: "CLARIFICATION", actedBy: req.user.id, actedAs, remarks });
      if (!changed) throw new HttpError(409, "Final approval was already decided by another approver");
      await M.updateRequest(conn, id, { status: STATUS.CLARIFICATION, current_stage: null, clarification_stage: "FINAL" });
      await M.addHistory(conn, { requestId: id, round: r.round_no, event: "CLARIFICATION_REQUESTED", from: r.status, to: STATUS.CLARIFICATION, actorId: req.user.id, actorRole: actedAs, remarks });
      await N.clearActions(conn, id, [NOTIFY.FINAL_PENDING, NOTIFY.CLARIFICATION_REPLIED]);
      await N.notify(conn, [r.requested_by], {
        type: NOTIFY.CLARIFICATION,
        requestId: id,
        title: "Clarification needed",
        message: `${decidedBy.name || "The approver"} asked about ${r.request_no}: ${remarks}`,
      });
      return M.getRequest(id, conn);
    }

    // per-line decisions (lines not listed: approve as requested)
    const byId = new Map();
    for (const [k, d] of decisions.entries()) {
      const itemId = H.toId(d.item_id, `Decision ${k + 1}: line`);
      if (!items.some((i) => i.id === itemId)) throw new HttpError(400, `Decision ${k + 1}: the line does not belong to this request`);
      if (byId.has(itemId)) throw new HttpError(400, "A line is listed twice in the decisions");
      byId.set(itemId, d);
    }
    const results = items.map((it) => {
      const d = byId.get(it.id) || {};
      const dec = action === "REJECT" ? "REJECT" : H.oneOf(d.decision, `${it.item_name}: decision`, ["APPROVE", "MODIFY", "REJECT"], { APPROVED: "APPROVE", MODIFIED: "MODIFY", REJECTED: "REJECT", PARTIAL: "MODIFY" }) || "APPROVE";
      const lineRemarks = H.text(d.remarks, `${it.item_name}: remarks`, { max: 500 }) || null;
      if (dec === "REJECT") {
        const why = lineRemarks || remarks;
        if (!why) throw new HttpError(400, `${it.item_name}: rejection remarks are mandatory`);
        return { it, item_status: ITEM.REJECTED, approved_qty: 0, approved_type: null, approved_value: null, approved_per_unit: null, approved_amount: 0, decision_remarks: why };
      }
      let qty = it.requested_qty;
      let type = it.discount_type;
      let value = it.requested_value;
      if (dec === "MODIFY") {
        if (d.approved_qty !== undefined && d.approved_qty !== null && d.approved_qty !== "") {
          qty = H.qty(d.approved_qty, `${it.item_name}: approved quantity`, { required: true, positive: true });
        }
        if (d.discount_type !== undefined && d.discount_type !== null && d.discount_type !== "") {
          type = H.oneOf(d.discount_type, `${it.item_name}: discount type`, ["PERCENT", "AMOUNT"], { "%": "PERCENT", RS: "AMOUNT", "₹": "AMOUNT" });
        }
        if (d.discount_value !== undefined && d.discount_value !== null && d.discount_value !== "") value = Number(d.discount_value);
      }
      if (qty > it.requested_qty + 1e-9) throw new HttpError(400, `${it.item_name}: approved quantity cannot be more than requested (${C.fmtQty(it.requested_qty)})`);
      // fixed in Rs per unit now, from the price snapshot of the request (decision 2)
      const perUnit = C.discountPerUnit({ type, value, baseRate: it.base_rate, regular: it.regular_discount_per_unit, maxPct: settings.max_discount_pct, label: it.item_name });
      if (perUnit > it.requested_per_unit + 1e-9) {
        throw new HttpError(400, `${it.item_name}: the approved discount (₹${perUnit.toFixed(2)}/unit) cannot be more than requested (₹${it.requested_per_unit.toFixed(2)}/unit)`);
      }
      const same = Math.abs(qty - it.requested_qty) < 1e-9 && Math.abs(perUnit - it.requested_per_unit) < 0.005;
      return {
        it,
        item_status: same ? ITEM.APPROVED : ITEM.MODIFIED,
        approved_qty: C.r3(qty),
        approved_type: type,
        approved_value: C.r4(value),
        approved_per_unit: perUnit,
        approved_amount: C.r2(qty * perUnit),
        decision_remarks: lineRemarks,
      };
    });

    const approvedLines = results.filter((x) => x.item_status !== ITEM.REJECTED);
    if (action === "APPROVE" && !approvedLines.length) {
      if (!remarks && results.some((x) => !x.decision_remarks)) throw new HttpError(400, "Rejection remarks are mandatory");
      action = "REJECT";
    }
    const allExact = results.every((x) => x.item_status === ITEM.APPROVED);
    const newStatus = action === "REJECT" ? STATUS.REJECTED : allExact ? STATUS.APPROVED : STATUS.PARTIALLY_APPROVED;
    const stageStatus = action === "REJECT" ? "REJECTED" : allExact ? "APPROVED" : "PARTIALLY_APPROVED";

    const changed = await M.decideApproval(conn, pending.id, { status: stageStatus, actedBy: req.user.id, actedAs, remarks });
    if (!changed) throw new HttpError(409, "Final approval was already decided by another approver");

    for (const x of results) {
      await M.decideItem(conn, x.it.id, x);
      await M.addHistory(conn, {
        requestId: id,
        itemId: x.it.id,
        round: r.round_no,
        event: "ITEM_DECIDED",
        to: x.item_status,
        actorId: req.user.id,
        actorRole: actedAs,
        remarks: x.decision_remarks,
        data: {
          requested: { qty: x.it.requested_qty, type: x.it.discount_type, value: x.it.requested_value, per_unit: x.it.requested_per_unit },
          approved: x.item_status === ITEM.REJECTED ? null : { qty: x.approved_qty, type: x.approved_type, value: x.approved_value, per_unit: x.approved_per_unit, amount: x.approved_amount },
        },
      });
    }
    const today = H.todayIST();
    const approvedValue = C.r2(approvedLines.reduce((s, x) => s + x.approved_amount, 0));
    const fields = {
      status: newStatus,
      current_stage: null,
      approved_discount_value: newStatus === STATUS.REJECTED ? 0 : approvedValue,
      final_decided_by: req.user.id,
      final_decided_as: actedAs,
      final_remarks: remarks,
    };
    if (newStatus !== STATUS.REJECTED) {
      fields.valid_from = today;
      fields.valid_till = C.addDays(today, settings.validity_days - 1);
    }
    await M.updateRequest(conn, id, fields);
    await conn.query(`UPDATE adr_requests SET final_decided_at = NOW() WHERE id = ?`, [id]);
    await M.clearOpenKeys(conn, id);
    const event = newStatus === STATUS.REJECTED ? "FINAL_REJECTED" : newStatus === STATUS.APPROVED ? "FINAL_APPROVED" : "FINAL_PARTIALLY_APPROVED";
    await M.addHistory(conn, {
      requestId: id,
      round: r.round_no,
      event,
      from: r.status,
      to: newStatus,
      actorId: req.user.id,
      actorRole: actedAs,
      remarks,
      data: { approved_discount_value: fields.approved_discount_value, valid_from: fields.valid_from || null, valid_till: fields.valid_till || null },
    });
    await N.clearActions(conn, id, [NOTIFY.FINAL_PENDING, NOTIFY.CLARIFICATION_REPLIED]);

    const who = decidedBy.name || "Final approver";
    const notifyIds = [r.requested_by, r.rsm_user_id].filter(Boolean);
    if (newStatus === STATUS.REJECTED) {
      await N.notify(conn, notifyIds, {
        type: NOTIFY.REJECTED,
        requestId: id,
        title: "Additional discount rejected",
        message: `${label(r)} was rejected by ${who}. Reason: ${remarks || results.map((x) => x.decision_remarks).filter(Boolean).join("; ")}`,
      });
    } else {
      const rejected = results.filter((x) => x.item_status === ITEM.REJECTED).length;
      const modified = results.filter((x) => x.item_status === ITEM.MODIFIED).length;
      await N.notify(conn, notifyIds, {
        type: newStatus === STATUS.APPROVED ? NOTIFY.APPROVED : NOTIFY.PARTIALLY_APPROVED,
        requestId: id,
        title: newStatus === STATUS.APPROVED ? "Additional discount approved" : "Additional discount partially approved",
        message: `${label(r)}: ${C.fmtMoney(approvedValue)} approved by ${who}, valid till ${fields.valid_till}${modified ? `, ${modified} line(s) modified` : ""}${rejected ? `, ${rejected} line(s) rejected` : ""}. It can now be used on sales for this party.`,
      });
    }
    return M.getRequest(id, conn);
  });
};

// ---------------------------------------------------------------- cancel
const cancel = async (req, id, body = {}) => {
  const acc = await A.access(req);
  const reason = H.text(body.reason, "Reason", { max: 500 }) || null;
  return txn(async (conn) => {
    const r = await lockRequest(conn, id);
    checkVersion(r, body);
    const owner = isOwner(req, r);
    const canCancelCode = A.has(acc, CODES.CANCEL);
    if (K.CANCELLABLE_OPEN.includes(r.status)) {
      if (!(owner && (A.has(acc, CODES.CREATE) || canCancelCode)) && !canCancelCode) {
        throw new HttpError(403, "Only the employee who raised it, or a user with cancel permission, can cancel this request");
      }
      if (!owner && !reason) throw new HttpError(400, "Write the reason for cancelling");
    } else if (K.ACTIVE.includes(r.status)) {
      if (!canCancelCode) throw new HttpError(403, "Cancelling an approved discount needs the cancel permission");
      if (!reason) throw new HttpError(400, "Write the reason for cancelling");
      const items = await M.getItems(id, conn, { lock: true });
      const held = items.filter((i) => i.reserved_qty > 0);
      if (held.length) {
        throw new HttpError(409, `Sales orders waiting for approval still hold ${held.map((i) => `${C.fmtQty(i.reserved_qty)} of ${i.item_name}`).join(", ")}. Approve or reject those orders first.`);
      }
    } else {
      throw new HttpError(409, `A request that is ${r.status_label} cannot be cancelled`);
    }
    const pendingRsm = r.status === STATUS.PENDING_RSM ? r.rsm_user_id : null;
    const pendingFinal = r.status === STATUS.PENDING_FINAL;
    await M.cancelPendingApprovals(conn, id, req.user.id, reason || "Cancelled");
    await M.updateRequest(conn, id, { status: STATUS.CANCELLED, current_stage: null, cancelled_by: req.user.id, cancel_reason: reason });
    await conn.query(`UPDATE adr_requests SET cancelled_at = NOW() WHERE id = ?`, [id]);
    await M.clearOpenKeys(conn, id);
    await M.addHistory(conn, {
      requestId: id,
      round: r.round_no,
      event: "CANCELLED",
      from: r.status,
      to: STATUS.CANCELLED,
      actorId: req.user.id,
      actorRole: owner ? "REQUESTER" : acc.isAdmin ? acc.role : "PERMISSION",
      remarks: reason,
      data: K.ACTIVE.includes(r.status) ? { unused_discount_value: r.balance_discount_value } : undefined,
    });
    await N.clearActions(conn, id);
    const recipients = [];
    if (pendingRsm) recipients.push(pendingRsm);
    if (pendingFinal) recipients.push(...(await A.finalApproverIds(conn, [r.requested_by])));
    if (!owner) recipients.push(r.requested_by);
    await N.notify(conn, recipients.filter((x) => Number(x) !== Number(req.user.id)), {
      type: NOTIFY.CANCELLED,
      requestId: id,
      title: "Additional discount cancelled",
      message: `${label(r)} was cancelled${reason ? `: ${reason}` : ""}.`,
    });
    return M.getRequest(id, conn);
  });
};

// ---------------------------------------------------------------- credit review (information only)
const creditReview = async (req, id, body = {}) => {
  const acc = await A.access(req);
  const note = H.text(body.note, "Credit review note", { max: 500 }) || null;
  return txn(async (conn) => {
    const r = await lockRequest(conn, id);
    const isRsmStage = r.status === STATUS.PENDING_RSM && Number(r.rsm_user_id) === Number(req.user.id);
    const isFinalStage = r.status === STATUS.PENDING_FINAL && A.canFinal(acc);
    if (!isRsmStage && !isFinalStage) throw new HttpError(403, "Only the approver of the current stage can record the credit review");
    if (Number(r.requested_by) === Number(req.user.id)) throw new HttpError(403, "You cannot review your own request");
    await M.updateRequest(conn, id, { credit_review_done: 1, credit_review_note: note, credit_review_by: req.user.id });
    await conn.query(`UPDATE adr_requests SET credit_review_at = NOW() WHERE id = ?`, [id]);
    await M.addHistory(conn, { requestId: id, round: r.round_no, event: "CREDIT_REVIEW", from: r.status, to: r.status, actorId: req.user.id, actorRole: isRsmStage ? "RSM" : A.finalActedAs(acc), remarks: note });
    return M.getRequest(id, conn);
  });
};

module.exports = {
  parseList,
  buildLines,
  totalsOf,
  create,
  update,
  submit,
  reply,
  rsmDecision,
  finalDecision,
  cancel,
  creditReview,
  canEdit,
  ensureCurrentRsm,
  txn,
};
