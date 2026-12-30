import { useCallback, useEffect, useState } from 'react';
import { apiRequest } from '../../api.js';
import Button from '../ui/Button/Button';
import styles from './MfaPanel.module.css';

/**
 * Self-service TOTP enrollment and status. Operators and administrators need
 * MFA before sensitive actions such as incident dispatch.
 */
export default function MfaPanel() {
  const [status, setStatus] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [enrollment, setEnrollment] = useState(null);
  const [token, setToken] = useState('');
  const [message, setMessage] = useState('');

  const load = useCallback(async () => {
    try {
      const data = await apiRequest('/auth/mfa/status');
      setStatus(data);
    } catch (requestError) {
      setError(requestError.message);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const startEnrollment = useCallback(async () => {
    setError('');
    setMessage('');
    setBusy(true);
    try {
      const data = await apiRequest('/auth/mfa/enroll', { method: 'POST' });
      setEnrollment(data);
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBusy(false);
    }
  }, []);

  const confirmEnrollment = useCallback(async () => {
    setError('');
    setMessage('');
    setBusy(true);
    try {
      await apiRequest('/auth/mfa/verify-enrollment', { method: 'POST', body: { token: token.trim() } });
      setEnrollment(null);
      setToken('');
      setMessage('MFA is enabled for your account.');
      await load();
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBusy(false);
    }
  }, [load, token]);

  return (
    <section className={styles.panel} aria-label="Multi-factor authentication">
      <div className={styles.head}>
        <div>
          <p className={styles.eyebrow}>Account security</p>
          <h3 className={styles.title}>Multi-factor authentication</h3>
        </div>
        {status ? (
          <span className={styles.badge} data-on={status.mfaEnabled ? 'true' : 'false'}>
            {status.mfaEnabled ? 'Enabled' : 'Not enrolled'}
          </span>
        ) : null}
      </div>

      {error ? <p className={styles.error} role="alert">{error}</p> : null}
      {message ? <p className={styles.notice} role="status">{message}</p> : null}

      {status && !status.mfaEnabled && !enrollment ? (
        <>
          {status.mfaRequired ? (
            <p className={styles.copy}>
              Your role requires MFA before approval or dispatch actions.
            </p>
          ) : null}
          <Button type="button" variant="primary" loading={busy} disabled={busy} onClick={startEnrollment}>
            Set up authenticator
          </Button>
        </>
      ) : null}

      {status?.mfaEnabled ? (
        <p className={styles.copy}>
          Authenticator is linked. Backup codes remaining: {status.backupCodesRemaining ?? 0}.
        </p>
      ) : null}

      {enrollment ? (
        <div className={styles.enroll}>
          <p className={styles.copy}>
            Add this secret to your authenticator app, then enter the 6-digit code.
          </p>
          <code className={styles.secret}>{enrollment.secret}</code>
          <p className={styles.copy}>
            Backup codes (save them now): {enrollment.backupCodes?.join(', ')}
          </p>
          <label className={styles.field}>
            <span>6-digit code</span>
            <input
              value={token}
              onChange={(event) => setToken(event.target.value)}
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
            />
          </label>
          <Button type="button" variant="primary" loading={busy} disabled={busy || token.trim().length < 6} onClick={confirmEnrollment}>
            Verify and enable
          </Button>
        </div>
      ) : null}
    </section>
  );
}
