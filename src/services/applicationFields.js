// src/services/applicationFields.js
// Same rules as the server's careerFormFields.js (the server checks again).

export const MARKETING = 'MARKETING';
export const OTHER = 'OTHER';
const MARKETING_DEPT = /market/i; // keep the same as the backend

export const profileOfDepartment = (department) => (MARKETING_DEPT.test(department || '') ? MARKETING : OTHER);

const QUALIFICATIONS = [
  '10th', '12th', 'ITI / Diploma', 'Graduate', 'B.Sc Agriculture', 'M.Sc Agriculture',
  'MBA', 'MCA', 'Post Graduate', 'Other',
];
const NOTICE = ['Immediate', '15 days', '30 days', '60 days', '90 days'];

const REQ = 'required';
const OPT = 'optional';

export const FIELDS = [
  { key: 'address', label: 'Address', type: 'textarea', max: 500, m: REQ, o: REQ },
  { key: 'highest_qualification', label: 'Highest Qualification', type: 'select', options: QUALIFICATIONS, m: REQ, o: REQ },
  { key: 'total_experience', label: 'Years of Experience', max: 50, placeholder: 'e.g. 3 years / Fresher', o: REQ },
  { key: 'skills', label: 'Skills', type: 'textarea', max: 1000, o: REQ },
  { key: 'field_experience', label: 'Field Experience', max: 100, placeholder: 'e.g. 2 years / Fresher', m: REQ },
  { key: 'working_area', label: 'Working Area', max: 255, placeholder: 'Districts / tehsils', m: REQ },
  { key: 'last_company', label: 'Current / Last Company', max: 150, placeholder: 'Write Fresher if none', m: REQ, o: OPT },
  { key: 'last_designation', label: 'Current / Last Designation', max: 120, placeholder: 'Write Fresher if none', m: REQ, o: OPT },
  { key: 'current_ctc', label: 'Current / Last CTC', max: 50, placeholder: 'e.g. 30k per month, 3.6 LPA', m: REQ, o: REQ },
  { key: 'expected_ctc', label: 'Expected CTC', max: 50, placeholder: 'e.g. 35k per month', m: REQ, o: REQ },
  { key: 'notice_period', label: 'Notice Period', type: 'select', options: NOTICE, m: REQ, o: OPT },
  { key: 'industry_experience', label: 'Seed / Agri-input Industry Experience', type: 'yesno', m: OPT },
  { key: 'industry_experience_years', label: 'Years in this Industry', max: 50, m: OPT, showIf: (f) => f.industry_experience === 'yes' },
  { key: 'last_year_target', label: 'Last Year Sales Target', max: 150, placeholder: 'e.g. 50 lakh', m: OPT },
  { key: 'last_year_achieved', label: 'Last Year Achieved Sales', max: 150, placeholder: 'e.g. 42 lakh', m: OPT },
  { key: 'crops_products', label: 'Crops / Products Sold', type: 'textarea', max: 1000, m: OPT },
  { key: 'willing_to_relocate', label: 'Willing to Relocate / Travel', type: 'yesno', m: REQ },
  { key: 'preferred_location', label: 'Preferred Work Location', max: 150, m: OPT },
  { key: 'two_wheeler_licence', label: 'Two-wheeler and Driving Licence', type: 'yesno', m: OPT },
  { key: 'reason_for_leaving', label: 'Reason for Leaving', type: 'textarea', max: 1000, m: OPT },
];

export const fieldsFor = (profile, form) => {
  if (!profile) return [];
  return FIELDS.map((f) => ({ ...f, rule: profile === MARKETING ? f.m : f.o }))
    .filter((f) => f.rule && (!f.showIf || f.showIf(form)));
};

export const emptyExtra = () => ({ applicant_type: '', ...Object.fromEntries(FIELDS.map((f) => [f.key, ''])) });

export const checkExtra = (form, profile) => {
  if (!profile) return { applicant_type: 'Please select the department' };
  const errors = {};
  fieldsFor(profile, form).forEach((f) => {
    if (f.rule === REQ && !String(form[f.key] || '').trim()) errors[f.key] = `${f.label} is required`;
  });
  return errors;
};

// only the fields of the visible form are sent
export const extraPayload = (form, profile) =>
  Object.fromEntries(fieldsFor(profile, form).map((f) => [f.key, String(form[f.key] || '').trim()]));