// Documents a candidate may be asked to bring for an interview.
// key = what the frontend sends, label = what the candidate sees in the email.
const INTERVIEW_DOCUMENTS = [
  { key: "AADHAAR", label: "Aadhaar Card" },
  { key: "PAN", label: "PAN Card" },
  { key: "EDUCATION", label: "Education Documents" },
  { key: "BANK_DETAILS", label: "Bank Details" },
  { key: "DL", label: "Driving Licence (DL)" },
  { key: "JOINING_LETTER", label: "Last Company Joining Letter" },
  { key: "SALARY_STATEMENT", label: "Last Company 6 Months Salary Account Statement" },
  { key: "SALARY_SLIPS", label: "Last Company Last 3 Months Salary Slips" },
  { key: "PHOTOS", label: "2 Passport Size Photographs" },
];

const LABELS = Object.fromEntries(INTERVIEW_DOCUMENTS.map((d) => [d.key, d.label]));

// Keeps only valid keys, removes duplicates, returns them in the standard list order.
const cleanKeys = (input) => {
  if (!Array.isArray(input)) return [];
  const chosen = new Set(input.map((k) => String(k || "").trim().toUpperCase()));
  return INTERVIEW_DOCUMENTS.filter((d) => chosen.has(d.key)).map((d) => d.key);
};

const labelsOf = (keys) => (keys || []).map((k) => LABELS[k]).filter(Boolean);

module.exports = { INTERVIEW_DOCUMENTS, cleanKeys, labelsOf };