/**
 * Email notification channel.
 *
 * Render's free web services block outbound SMTP (ports 25, 465, 587), so this
 * sends through a provider's HTTPS API instead:
 *   brevo  — POST https://api.brevo.com/v3/smtp/email  (300/day free)
 *   resend — POST https://api.resend.com/emails        (3,000/month free)
 *
 * Configure EMAIL_PROVIDER (brevo | resend), the matching API key and a
 * verified sender in EMAIL_FROM.
 */

const REQUEST_TIMEOUT_MS = 10000;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeEmail(email) {
  if (!email) return null;
  const cleaned = String(email).trim().toLowerCase();
  return EMAIL_PATTERN.test(cleaned) ? cleaned : null;
}

/**
 * EMAIL_PROVIDER wins when set; otherwise the first provider with a key.
 */
export function emailProvider() {
  const explicit = String(process.env.EMAIL_PROVIDER || '').trim().toLowerCase();
  if (explicit === 'brevo' || explicit === 'resend') return explicit;
  if (process.env.RESEND_API_KEY || process.env.EMAIL_API_KEY) {
    return process.env.RESEND_API_KEY ? 'resend' : 'brevo';
  }
  if (process.env.BREVO_API_KEY) return 'brevo';
  return null;
}

function providerKey(provider) {
  if (provider === 'resend') return process.env.RESEND_API_KEY || process.env.EMAIL_API_KEY;
  return process.env.BREVO_API_KEY || process.env.EMAIL_API_KEY;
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

async function sendViaResend(to, subject, body, from) {
  const response = await postJson(
    'https://api.resend.com/emails',
    { from, to: [to], subject, text: body },
    { Authorization: `Bearer ${providerKey('resend')}` }
  );
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(`Resend HTTP ${response.status}: ${result?.message || JSON.stringify(result)}`);
  }
  return { sent: true, provider: 'resend', messageId: result?.id };
}

async function sendViaBrevo(to, subject, body, from) {
  const senderName = process.env.EMAIL_FROM_NAME || 'Metabolic City';
  const response = await postJson(
    'https://api.brevo.com/v3/smtp/email',
    {
      sender: { email: from, name: senderName },
      to: [{ email: to }],
      subject,
      textContent: body,
    },
    { 'api-key': providerKey('brevo') }
  );
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(`Brevo HTTP ${response.status}: ${result?.message || JSON.stringify(result)}`);
  }
  return { sent: true, provider: 'brevo', messageId: result?.messageId };
}

export async function sendEmail(to, subject, body) {
  const normalized = normalizeEmail(to);
  if (!normalized) {
    return { sent: false, reason: 'recipient_missing_or_invalid' };
  }

  const provider = emailProvider();
  if (!provider) {
    if (process.env.NODE_ENV !== 'production') {
      console.log(`[email-mock] To: ${normalized} | Subject: "${subject}" | ${body}`);
      return { sent: true, mocked: true, messageId: `mock_${Date.now()}` };
    }
    console.warn(`[email] No email provider configured; email notification bypassed for ${normalized}.`);
    return { sent: false, reason: 'email_not_configured' };
  }

  const from = normalizeEmail(process.env.EMAIL_FROM);
  if (!from) {
    return { sent: false, provider, reason: 'email_from_not_configured' };
  }

  try {
    return provider === 'resend'
      ? await sendViaResend(normalized, subject, body, from)
      : await sendViaBrevo(normalized, subject, body, from);
  } catch (error) {
    console.error(`[email] Failed to send email to ${normalized} via ${provider}:`, error.message);
    return { sent: false, provider, error: error.message };
  }
}
