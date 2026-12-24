const  axios  = require("axios");
const minioClient = require("../config/minio");
const { v4: uuidv4 } = require("uuid");
const minioPublicClient = require("../config/minioPublic");

const BUCKET = process.env.MINIO_BUCKET;

const folderMap = {
  user_document: "users/documents",
  profile_image: "users/profile",
  attendance_photo: "attendance/photos",
  product_image: "products/images",
  employee_letters: "employee/letter",
  bills: "employee/expenses/bills",
  visits: "employee/visits",
  visits_shop: "employee/visits/shop",           // NEW
  visits_documents: "employee/visits/documents", // NEW
  distributor_documents: "employee/dist-documents",
  distributor_agreement: 'distributor/dist-letters',
  
  company: 'company/images',
  txn_payments: "txn-master/payment",
  txn_receipt: "txn-master/receipt",
  txn_sales: "txn-master/sales",
  txn_purchase: "txn-master/purchase",
  txn_debitNote: "txn-master/debitNote",
  txn_creditNote: "txn-master/creditNote",
  approval_returns: "approval/returns",
  salary_slips: "employee/salary-slip",
  qr_code: "template",
  demo_proofs: "demo/proofs",
  demo_results: "demo/results",
  task_proof: "task/task_proof",
  adr_documents: "additional-discount/documents",
  penalty_evidence: "hr/penalty/evidence", // NEW (crm11) — penalty request evidence
  distributor_drafts: "distributor/drafts",   // FIX 01-Dec — distributor onboarding drafts (distributorDraft.controller)
  abs_payment: "abs/payment-proofs",          // FIX 01-Dec — ABS advance payment proof (absPayment.controller)
  abs_delivery: "abs/delivery-pod",           // FIX 01-Dec — ABS proof of delivery (absDispatch.controller)
  chat_documents: "chat/documents", chat_images: "chat/images", chat_kyc: "chat/kyc", chat_groups: "chat/groups",
  txn_drafts: "drafts/transactions",          // NEW (transaction drafts) — files saved with a draft
};

const uploadFileToMinio = async (file, type, options = {}) => {
  if (!file) {
    throw new Error("File is required");
  }

  if (!type || !folderMap[type]) {
    throw new Error("Invalid upload type");
  }

  const folder = folderMap[type];
  const fileExtension = file.originalname.split(".").pop();

  let fileName;

  //  SPECIAL CASE: user documents (overwrite logic)
  if (type === "user_document" && options.user_id && options.document_type) {
    fileName = `${folder}/${options.user_id}/${options.document_type}.${fileExtension}`;
  } else {
    //  DEFAULT (random file for others)
    fileName = `${folder}/${uuidv4()}.${fileExtension}`;
  }

  await minioClient.putObject(
    BUCKET,
    fileName,
    file.buffer,
    file.size,
    { "Content-Type": file.mimetype }
  );

  return {
  object_path: fileName,   // store this in DB
  file_url: `${process.env.MINIO_PUBLIC_URL}/${BUCKET}/${fileName}` // optional (not used)
};
};

// const getPresignedUrl = async (objectPath, expiry = 60 * 60) => {
//   try {
//     const url = await minioClient.presignedGetObject(
//       BUCKET,
//       objectPath,
//       expiry // seconds (1 hour default)
//     );
//     return url;
//   } catch (err) {
//     throw err;
//   }
// };

const getPresignedUrl = async (objectPath, expiry = 60 * 60) => {
  try {
    return await minioPublicClient.presignedGetObject(
      BUCKET,
      objectPath,
      expiry
    );
  } catch (err) {
    throw err;
  }
};

 async function fetchMinioObjectAsBuffer(objectPath) {
  if (!objectPath) return null;

  const url = await getPresignedUrl(objectPath);
  const response = await axios.get(url, { responseType: "arraybuffer" });

  return {
    buffer: Buffer.from(response.data),
    mimeType: response.headers["content-type"] || "image/jpeg",
  };
}

module.exports = { uploadFileToMinio, getPresignedUrl , fetchMinioObjectAsBuffer};