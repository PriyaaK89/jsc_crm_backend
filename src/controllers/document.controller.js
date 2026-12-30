
const minioClient = require("../config/minio");
const minioPublicClient = require("../config/minioPublic");
const db = require("../config/db");
const hrDraft = require("./hrDraft.controller"); // NEW (Dec 2026 - Package HR): mark the letter draft as uploaded

const BUCKET = process.env.MINIO_BUCKET;;

exports.uploadEmployeeLetter = async (req, res) => {
  try {
    const file = req.file;
    const { employee_id, document_type, employee_name, reference_no } = req.body;

    if (!file) {
      return res.status(400).json({
        message: "PDF file is required",
      });
    }

    if (!document_type) {
      return res.status(400).json({
        message: "document_type is required",
      });
    }

    // NEW (Dec 2026 - Package HR): clear messages instead of a server error for a bad request
    if (!employee_id || !Number.isInteger(Number(employee_id)) || Number(employee_id) <= 0) {
      return res.status(400).json({
        message: "Valid employee_id is required",
      });
    }
    const looksPdf = file.mimetype === "application/pdf" || /\.pdf$/i.test(String(file.originalname || ""));
    if (!looksPdf) {
      return res.status(400).json({
        message: "Only PDF files can be uploaded",
      });
    }

    const cleanName = String(employee_name || "employee").replace(/\s+/g, "_").toLowerCase();

    const fileName = `employee/letter/${document_type}_${cleanName}_${employee_id}.pdf`;

    // Keep internal MinIO client for uploading.
    await minioClient.putObject(
      BUCKET,
      fileName,
      file.buffer,
      file.size,
      { "Content-Type": "application/pdf" }
    );

    console.log({
      employee_id,
      document_type,
      fileName,
      reference_no
    });

    const [result] = await db.query(
      `INSERT INTO employee_documents
      (employee_id, document_type, file_url, reference_no)
      VALUES (?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE file_url = VALUES(file_url),
       reference_no = IF(
        reference_no IS NULL OR reference_no = '',
        VALUES(reference_no),
        reference_no
    )`,
      [employee_id, document_type, fileName, reference_no]
    );

    console.log("BODY:", req.body);
    console.log("REFERENCE:", req.body.reference_no);
    console.log(result);

    // NEW (Dec 2026 - Package HR): the saved Offer / Joining Letter draft now shows "Uploaded".
    // Never throws, so a draft problem cannot turn this successful upload into an error.
    await hrDraft.markLetterUploaded(employee_id, document_type, reference_no, req.user?.id || null);

    res.json({
      message: "Letter uploaded successfully",
      file_path: fileName
    });

  } catch (error) {
    console.log("ERROR:", error);

    res.status(500).json({
      message: error.message,
      code: error.code,
      errno: error.errno,
      sqlMessage: error.sqlMessage,
      sql: error.sql
    });
  }
};

exports.getEmployeeDocumentsByEmployee = async (req, res) => {
  try {
    const { employee_id } = req.params;

    const [rows] = await db.query(
      `SELECT 
        ed.id,
        ed.employee_id,
        u.name AS employee_name,
        ed.document_type,
        ed.file_url,
        ed.signing_status,
        ed.leegality_document_id,
        ed.signed_file_url,
        ed.created_at
      FROM employee_documents ed
      LEFT JOIN users u ON u.id = ed.employee_id
      WHERE ed.employee_id = ?
      ORDER BY ed.created_at DESC`,
      [employee_id]
    );

    const data = await Promise.all(
      rows.map(async (doc) => {

        let filePreview = null;
        let signedPreview = null;

        // Generate HTTPS preview URL.
        if (doc.file_url) {
          filePreview = await minioPublicClient.presignedGetObject(
            BUCKET,
            doc.file_url,
            60 * 5
          );
        }

        // Generate HTTPS signed-document preview URL.
        if (doc.signed_file_url) {
          signedPreview = await minioPublicClient.presignedGetObject(
            BUCKET,
            doc.signed_file_url,
            60 * 5
          );
        }

        return {
          ...doc,
          file_url: filePreview,
          signed_file_url: signedPreview
        };

      })
    );

    res.json({ data });

  } catch (error) {
    res.status(500).json({
      message: error.message
    });
  }
};
