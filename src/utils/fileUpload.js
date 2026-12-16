
const axios = require("axios");
const minioClient = require("../config/minio");
const minioPublicClient = require("../config/minioPublic");
const { v4: uuidv4 } = require("uuid");

const BUCKET = process.env.MINIO_BUCKET;

const folderMap = {
  user_document: "users/documents",
  profile_image: "users/profile",
  attendance_photo: "attendance/photos",
  product_image: "products/images",
  employee_letters: "employee/letter",
  bills: "employee/expenses/bills",
  visits: "employee/visits",
  visits_shop: "employee/visits/shop",
  visits_documents: "employee/visits/documents",
  distributor_documents: "employee/dist-documents",
  distributor_agreement: "distributor/dist-letters",
  company: "company/images",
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
  penalty_evidence: "hr/penalty/evidence",
  distributor_drafts: "distributor/drafts",
  abs_payment: "abs/payment-proofs",
  abs_delivery: "abs/delivery-pod",
  chat_documents: "chat/documents",
  chat_images: "chat/images",
  chat_kyc: "chat/kyc",
  chat_groups: "chat/groups",
  txn_drafts: "drafts/transactions",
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

  if (type === "user_document" && options.user_id && options.document_type) {
    fileName = `${folder}/${options.user_id}/${options.document_type}.${fileExtension}`;
  } else {
    fileName = `${folder}/${uuidv4()}.${fileExtension}`;
  }

  // Upload using internal Docker connection.
  await minioClient.putObject(
    BUCKET,
    fileName,
    file.buffer,
    file.size,
    { "Content-Type": file.mimetype }
  );

  return {
    object_path: fileName,
    file_url: `${process.env.MINIO_PUBLIC_URL}/${BUCKET}/${fileName}`,
  };
};

// Generate browser-facing URLs using the public MinIO hostname.
const getPresignedUrl = async (objectPath, expiry = 60 * 60) => {
  if (!objectPath) return null;

  return minioPublicClient.presignedGetObject(
    BUCKET,
    objectPath,
    expiry
  );
};

// Keep backend file fetching on the internal Docker connection.
async function fetchMinioObjectAsBuffer(objectPath) {
  if (!objectPath) return null;

  const internalUrl = await minioClient.presignedGetObject(
    BUCKET,
    objectPath,
    60 * 60
  );

  const response = await axios.get(internalUrl, {
    responseType: "arraybuffer",
  });

  return {
    buffer: Buffer.from(response.data),
    mimeType: response.headers["content-type"] || "image/jpeg",
  };
}

module.exports = {
  uploadFileToMinio,
  getPresignedUrl,
  fetchMinioObjectAsBuffer,
};
