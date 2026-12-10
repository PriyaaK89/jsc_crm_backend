const mysql = require('mysql2/promise');

const pool = mysql.createPool({
  host: process.env.DB_HOST,
  user: process.env.DB_USER,
  password: process.env.DB_PASS,
  database: process.env.DB_NAME,
  port: process.env.DB_PORT,
  waitForConnections: true,
  connectionLimit: 20,
  queueLimit: 30,
  connectTimeout: 10000,
  charset: "utf8mb4",
  dateStrings: true,
  timezone: "+05:30", // JS Date <-> MySQL conversion in IST
});

// Every new MySQL connection runs in IST, so NOW() / CURRENT_TIMESTAMP
// give the same time on live as on local
pool.pool.on('connection', (conn) => {
  conn.query("SET time_zone = '+05:30'");
});

// Test connection
(async () => {
  try {
    const connection = await pool.getConnection();
    const [[r]] = await connection.query(
      "SELECT NOW() AS now_time, @@session.time_zone AS tz"
    );
    console.log('MySQL connected successfully', r); // tz should be +05:30
    connection.release();
  } catch (error) {
    console.error('MySQL connection failed:', error.message);
  }
})();

module.exports = pool;