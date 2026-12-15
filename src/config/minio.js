const Minio = require("minio");

const minioClient = new Minio.Client({
  endPoint: "38.108.230.83",
  port: 9000,
  useSSL: false,
  accessKey: process.env.MINIO_ACCESS_KEY,
  secretKey: process.env.MINIO_SECRET_KEY,
});

module.exports = minioClient;