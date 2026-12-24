
const Minio = require("minio");

const minioEndpoint = process.env.MINIO_ENDPOINT;
const minioPort = Number(process.env.MINIO_PORT || 9000);
const minioUseSSL = process.env.MINIO_USE_SSL === "true";

if (!minioEndpoint) {
  throw new Error("MINIO_ENDPOINT is missing from environment variables");
}

const minioClient = new Minio.Client({
  endPoint: minioEndpoint,
  port: minioPort,
  useSSL: minioUseSSL,
  accessKey: process.env.MINIO_ACCESS_KEY,
  secretKey: process.env.MINIO_SECRET_KEY,
});

module.exports = minioClient;
