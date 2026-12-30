/**
 * Normalizes phone numbers to standard E.164 format.
 * Defaults to India (+91) if 10 digits provided without country code.
 */
function normalizePhoneNumber(phone) {
  if (!phone) return null;
  const cleaned = String(phone).replace(/[^\d+]/g, '');
  if (cleaned.startsWith('+')) return cleaned;
  if (cleaned.length === 10) return `+91${cleaned}`;
  if (cleaned.length === 12 && cleaned.startsWith('91')) return `+${cleaned}`;
  return cleaned;
}

const REQUEST_TIMEOUT_MS = 10000;

async function postForm(url, bodyParams, headers = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
      body: bodyParams,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
}

async function postJson(url, payload, headers = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
}

function twilioConfigured() {
  const { TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER } = process.env;
  return Boolean(TWILIO_ACCOUNT_SID && TWILIO_AUTH_TOKEN && TWILIO_FROM_NUMBER);
}

const SMS_OFF_VALUES = new Set(['none', 'off', 'disabled', 'false']);

/** True when SMS is switched off explicitly (for example SMS_PROVIDER=none). */
export function smsDisabled() {
  const explicit = String(process.env.SMS_PROVIDER || '').trim().toLowerCase();
  return SMS_OFF_VALUES.has(explicit);
}

/**
 * Which gateway to use. SMS_PROVIDER (twilio | textbelt | textbee) wins when
 * set; none/off disables SMS even when credentials exist.
 */
export function smsProvider() {
  if (smsDisabled()) return null;
  const explicit = String(process.env.SMS_PROVIDER || '').trim().toLowerCase();
  if (explicit === 'textbelt' || explicit === 'twilio' || explicit === 'textbee') return explicit;
  if (process.env.TEXTBEE_API_KEY) return 'textbee';
  if (process.env.TEXTBELT_API_KEY) return 'textbelt';
  if (twilioConfigured()) return 'twilio';
  return null;
}

async function sendViaTwilio(to, body) {
  const { TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER } = process.env;
  const credentials = Buffer.from(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`).toString('base64');

  const response = await postForm(
    `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json`,
    new URLSearchParams({ To: to, From: TWILIO_FROM_NUMBER, Body: body }),
    { Authorization: `Basic ${credentials}` }
  );

  if (!response.ok) {
    const errBody = await response.text();
    throw new Error(`Twilio HTTP ${response.status}: ${errBody}`);
  }

  const result = await response.json();
  return { sent: true, provider: 'twilio', messageId: result.sid };
}

/**
 * Textbelt: https://textbelt.com. The public key "textbelt" sends one free
 * text per day to any supported destination (India included); a paid key
 * raises the daily quota. Set TEXTBELT_API_KEY to use your own key.
 */
async function sendViaTextbelt(to, body) {
  const key = process.env.TEXTBELT_API_KEY || 'textbelt';

  const response = await postForm(
    'https://textbelt.com/text',
    new URLSearchParams({ phone: to, message: body, key })
  );

  const result = await response.json().catch(() => null);

  if (!response.ok) {
    throw new Error(`Textbelt HTTP ${response.status}: ${JSON.stringify(result)}`);
  }
  if (!result || result.success === false) {
    const reasonText = result?.error || 'unknown_error';
    console.warn(`[sms] Textbelt refused message to ${to}: ${reasonText}`);
    return { sent: false, provider: 'textbelt', reason: reasonText, quotaRemaining: result?.quotaRemaining };
  }

  return {
    sent: true,
    provider: 'textbelt',
    messageId: result.textId ? String(result.textId) : undefined,
    quotaRemaining: result.quotaRemaining,
  };
}

/**
 * textbee: https://textbee.dev. Free plan sends 300 messages/month (50/day)
 * through an Android phone you register; no card and no trial credits.
 * Needs TEXTBEE_API_KEY and, optionally, TEXTBEE_DEVICE_ID when the account
 * has more than one device.
 */
async function sendViaTextbee(to, body) {
  const apiKey = process.env.TEXTBEE_API_KEY;
  if (!apiKey) throw new Error('TEXTBEE_API_KEY is not set');

  const baseUrl = (process.env.TEXTBEE_BASE_URL || 'https://api.textbee.dev/api/v1').replace(/\/$/, '');
  const payload = { recipients: [to], message: body };
  if (process.env.TEXTBEE_DEVICE_ID) payload.deviceId = process.env.TEXTBEE_DEVICE_ID;

  const response = await postJson(`${baseUrl}/gateway/send-sms`, payload, { 'x-api-key': apiKey });
  const result = await response.json().catch(() => null);

  if (!response.ok) {
    const detail = result?.message || result?.error || JSON.stringify(result);
    throw new Error(`textbee HTTP ${response.status}: ${detail}`);
  }

  const data = result?.data || result || {};
  return {
    sent: true,
    provider: 'textbee',
    messageId: data.smsBatchId || data.id || undefined,
    status: data.status,
  };
}

export async function sendSms(to, body) {
  const normalizedPhone = normalizePhoneNumber(to);
  if (!normalizedPhone) {
    return { sent: false, reason: 'recipient_missing_or_invalid' };
  }

  if (smsDisabled()) {
    return { sent: false, reason: 'sms_disabled' };
  }

  const provider = smsProvider();

  if (!provider) {
    if (process.env.NODE_ENV !== 'production') {
      console.log(`[sms-mock] To: ${normalizedPhone} | Message: "${body}"`);
      return { sent: true, mocked: true, messageId: `mock_${Date.now()}` };
    }
    console.warn(`[sms] No SMS provider configured; SMS notification bypassed for ${normalizedPhone}.`);
    return { sent: false, reason: 'sms_provider_not_configured' };
  }

  try {
    if (provider === 'textbelt') return await sendViaTextbelt(normalizedPhone, body);
    if (provider === 'textbee') return await sendViaTextbee(normalizedPhone, body);
    return await sendViaTwilio(normalizedPhone, body);
  } catch (error) {
    console.error(`[sms] Failed to send SMS to ${normalizedPhone} via ${provider}:`, error.message);
    return { sent: false, provider, error: error.message };
  }
}
