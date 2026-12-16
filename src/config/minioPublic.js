
const Minio = require("minio");

const publicUrl = new URL(process.env.MINIO_PUBLIC_URL);

const minioPublicClient = new Minio.Client({
  endPoint: publicUrl.hostname,
  port: Number(
    publicUrl.port ||
    (publicUrl.protocol === "https:" ? 443 : 80)
  ),
  useSSL: publicUrl.protocol === "https:",

  accessKey: process.env.MINIO_ACCESS_KEY,
  secretKey: process.env.MINIO_SECRET_KEY,

  // Avoid network-based bucket region discovery.
  region: process.env.MINIO_REGION || "us-east-1",
});

module.exports = minioPublicClient;
