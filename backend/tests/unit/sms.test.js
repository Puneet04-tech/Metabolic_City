import { jest } from '@jest/globals';
import { sendSms, smsDisabled, smsProvider } from '../../src/services/sms.js';

describe('SMS switch', () => {
  const keys = ['SMS_PROVIDER', 'TEXTBEE_API_KEY', 'TEXTBELT_API_KEY', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER'];
  const saved = {};
  const originalFetch = global.fetch;

  beforeEach(() => {
    for (const key of keys) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    global.fetch = originalFetch;
  });

  it('treats none/off as disabled even when gateway keys exist', async () => {
    process.env.SMS_PROVIDER = 'none';
    process.env.TEXTBEE_API_KEY = 'still-present';
    global.fetch = jest.fn();

    expect(smsDisabled()).toBe(true);
    expect(smsProvider()).toBeNull();
    const result = await sendSms('9999999999', 'test');
    expect(result).toEqual({ sent: false, reason: 'sms_disabled' });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('still selects a configured gateway when SMS is not disabled', () => {
    process.env.TEXTBEE_API_KEY = 'key';
    expect(smsDisabled()).toBe(false);
    expect(smsProvider()).toBe('textbee');
  });
});
