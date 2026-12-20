import { useEffect, useState } from 'react';
import { Mail } from 'lucide-react';
import { apiRequest } from '../../api.js';
import styles from './PendingApprovals.module.css';

/**
 * Operators see HIGH/CRITICAL plans that are waiting for an email decision.
 * The console never receives the one-time link: it stays only in the email.
 */
export default function PendingApprovals() {
  const [pending, setPending] = useState([]);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const data = await apiRequest('/v1/approval/requests');
        if (cancelled) return;
        setPending(Array.isArray(data?.pending) ? data.pending : []);
        setError('');
      } catch (requestError) {
        if (!cancelled) setError(requestError?.message || 'Approval queue unavailable.');
      }
    };
    load();
    const timer = setInterval(load, 30000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  return (
    <section className={styles.card} aria-label="Pending email approvals">
      <div className={styles.header}>
        <Mail size={13} aria-hidden="true" />
        <span className={styles.title}>Email approvals</span>
        <span className={styles.count}>{pending.length}</span>
      </div>
      {error ? <p className={styles.error}>{error}</p> : null}
      {!error && pending.length === 0 ? (
        <p className={styles.note}>No approval email is waiting.</p>
      ) : null}
      {pending.length ? (
        <ul className={styles.list}>
          {pending.slice(0, 3).map((item) => (
            <li key={item.id || item.h3Index} className={styles.item}>
              <span className={styles.cell}>{item.h3Index}</span>
              <span className={styles.meta}>
                {item.severity || 'HIGH'} · {item.minutesLeft} min left
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      <p className={styles.hint}>Open the link in the operator email to approve or reject.</p>
    </section>
  );
}
