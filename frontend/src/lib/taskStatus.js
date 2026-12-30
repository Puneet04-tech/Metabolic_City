/** The server's task statuses and the labels the crew sees. */
export const TASK_STATUSES = {
  APPROVED: { label: 'Assigned', step: 0 },
  DISPATCHED: { label: 'Assigned', step: 0 },
  ESCALATED: { label: 'Escalated', step: 0 },
  ACKNOWLEDGED: { label: 'Accepted', step: 1 },
  ARRIVED: { label: 'On site', step: 2 },
  RESOLVED: { label: 'Resolved', step: 3 },
};

/** The same lifecycle, as an operator reads it in the console and analytics. */
export const INCIDENT_STATUS_LABELS = {
  DETECTED: 'Detected',
  APPROVED: 'Approved',
  OVERRIDDEN: 'Overridden',
  DISPATCHED: 'Dispatched',
  ACKNOWLEDGED: 'Accepted',
  ARRIVED: 'On site',
  RESOLVED: 'Resolved',
  ESCALATED: 'Escalated',
};

/** The lifecycle order the operator console, analytics and pipeline chart use. */
export const INCIDENT_STATUS_ORDER = [
  'DETECTED',
  'APPROVED',
  'DISPATCHED',
  'ACKNOWLEDGED',
  'ARRIVED',
  'ESCALATED',
  'RESOLVED',
  'OVERRIDDEN',
];

export const incidentStatusLabel = (status) =>
  INCIDENT_STATUS_LABELS[String(status || '').toUpperCase()] ?? 'Other';

/** The badge severity for an incident status; every screen reads this one map. */
const STATUS_SEVERITY = {
  DETECTED: 'caution',
  APPROVED: 'caution',
  OVERRIDDEN: 'normal',
  DISPATCHED: 'caution',
  ACKNOWLEDGED: 'info',
  ARRIVED: 'info',
  RESOLVED: 'normal',
  ESCALATED: 'critical',
};

export const incidentStatusSeverity = (status) =>
  STATUS_SEVERITY[String(status || '').toUpperCase()] ?? 'caution';

export const TASK_STEPS = [
  { key: 'assigned', label: 'Assigned', status: 'APPROVED' },
  { key: 'accepted', label: 'Accepted', status: 'ACKNOWLEDGED' },
  { key: 'onSite', label: 'On site', status: 'ARRIVED' },
  { key: 'resolved', label: 'Resolved', status: 'RESOLVED' },
];

/** The status to send for the next action from the current one. */
export const nextStatusFor = (status) => {
  if (status === 'APPROVED' || status === 'DISPATCHED' || status === 'ESCALATED') return 'ACKNOWLEDGED';
  if (status === 'ACKNOWLEDGED') return 'ARRIVED';
  if (status === 'ARRIVED') return 'RESOLVED';
  return null;
};

/** The label of the primary action for the current status. */
export const actionLabelFor = (status) => {
  if (status === 'APPROVED' || status === 'DISPATCHED' || status === 'ESCALATED') return 'Accept task';
  if (status === 'ACKNOWLEDGED') return "I'm on site";
  if (status === 'ARRIVED') return 'Resolve task';
  return null;
};

/** The incident priority mapped onto the product's severity scale. */
export const PRIORITY_LABELS = {
  CRITICAL: 'Critical',
  HIGH: 'High',
  MODERATE: 'Moderate',
  LOW: 'Low',
};

export const priorityLabel = (priority) =>
  PRIORITY_LABELS[String(priority || '').toUpperCase()] ?? 'Unset';

export const prioritySeverity = (priority) => {
  const value = (priority || '').toUpperCase();
  if (value === 'CRITICAL') return 'critical';
  if (value === 'HIGH') return 'caution';
  if (value === 'MODERATE' || value === 'LOW') return 'normal';
  return 'normal';
};

export const PRIORITY_ORDER = ['CRITICAL', 'HIGH', 'MODERATE', 'LOW'];
