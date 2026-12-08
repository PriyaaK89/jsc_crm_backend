const IST = "+05:30";

// DB time -> IST string "YYYY-MM-DD HH:mm:ss"
const toIST = (col) =>
  `DATE_FORMAT(CONVERT_TZ(${col}, @@session.time_zone, '${IST}'), '%Y-%m-%d %H:%i:%s')`;

// IST value (a "?" param) -> DB time, for date filters
const fromIST = () => `CONVERT_TZ(?, '${IST}', @@session.time_zone)`;

module.exports = { toIST, fromIST };