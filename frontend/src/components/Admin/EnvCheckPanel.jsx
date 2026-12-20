import { useCallback, useEffect, useMemo, useState } from 'react';
import { CheckCircle2, RefreshCw, ShieldCheck, XCircle } from 'lucide-react';
import Button from '../ui/Button/Button';
import ErrorState from '../ui/ErrorState/ErrorState';
import Skeleton from '../ui/Skeleton/Skeleton';
import { apiRequest } from '../../api.js';
import styles from './EnvCheckPanel.module.css';

const SERVICES = [
  { id: 'node', title: 'Node service', subtitle: 'metabolic-city-api' },
  { id: 'python', title: 'Python service', subtitle: 'metabolic-city-intelligence' },
];

function groupChecks(checks) {
  const groups = new Map();
  for (const check of checks) {
    const name = check.group || 'Other';
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(check);
  }
  return [...groups.entries()].map(([label, rows]) => ({ label, rows }));
}

function statusLabel(check) {
  return check.ok ? 'True' : 'False';
}

export default function EnvCheckPanel() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const result = await apiRequest('/v1/system/env-check');
      setData(result);
    } catch (requestError) {
      setError(requestError.message || 'Environment check failed.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const serviceGroups = useMemo(() => {
    const checks = data?.checks || [];
    return SERVICES.map((service) => ({
      ...service,
      groups: groupChecks(checks.filter((check) => check.service === service.id)),
    }));
  }, [data]);

  const summary = data?.summary;
  const pythonReachable = data?.python?.reachable !== false;
  const requiredAllOk = Boolean(
    pythonReachable && summary && summary.complete !== false && summary.requiredOk === summary.requiredTotal
  );

  if (error && !data) {
    return <ErrorState title="Environment check could not be loaded" description={error} onRetry={load} />;
  }

  if (loading && !data) {
    return (
      <div className={styles.loading}>
        <Skeleton height={72} />
        <Skeleton height={280} />
      </div>
    );
  }

  return (
    <section className={styles.panel} aria-label="Environment check">
      <header className={styles.header}>
        <div className={styles.heading}>
          <div>
            <h2 className={styles.title}>Environment check</h2>
            <p className={styles.description}>
              Check the Render environment variables for both services. This page shows only True or
              False. It never shows secret values.
            </p>
          </div>
          <Button onClick={load} loading={loading} variant="primary">
            <RefreshCw size={14} aria-hidden="true" />
            {loading ? 'Checking...' : 'Check environment'}
          </Button>
        </div>
        <div className={styles.meta}>
          <ShieldCheck size={16} aria-hidden="true" />
          <span>
            {!pythonReachable
              ? 'Python checks are unavailable. This result is incomplete.'
              : requiredAllOk
              ? 'All required checks are True.'
              : 'Some required checks are False. Add the missing values in Render, then redeploy.'}
          </span>
          {data?.generatedAt ? (
            <span className={styles.checkedAt}>Last checked {new Date(data.generatedAt).toLocaleTimeString()}</span>
          ) : null}
        </div>
      </header>

      {error ? <p className={styles.inlineError}>{error}</p> : null}

      {summary ? (
        <div className={styles.summaryGrid} aria-label="Environment check summary">
          <div className={styles.summaryCard} data-ok={requiredAllOk ? 'true' : 'false'}>
            <span className={styles.summaryLabel}>Required checks</span>
            <strong className={styles.summaryValue}>
              {summary.requiredOk} / {summary.requiredTotal}
            </strong>
            <span className={styles.summaryNote}>
              {!pythonReachable
                ? 'Python checks not included'
                : requiredAllOk
                ? 'All required variables are ready'
                : 'Missing required variables'}
            </span>
          </div>
          <div className={styles.summaryCard} data-ok={summary.optionalOk === summary.optionalTotal ? 'true' : 'false'}>
            <span className={styles.summaryLabel}>Optional checks</span>
            <strong className={styles.summaryValue}>
              {summary.optionalOk} / {summary.optionalTotal}
            </strong>
            <span className={styles.summaryNote}>Provider and fallback settings</span>
          </div>
          <div className={styles.summaryCard} data-ok={pythonReachable && summary.ok === summary.total ? 'true' : 'false'}>
            <span className={styles.summaryLabel}>All checks</span>
            <strong className={styles.summaryValue}>
              {summary.ok} / {summary.total}
            </strong>
            <span className={styles.summaryNote}>Both services together</span>
          </div>
        </div>
      ) : null}

      {data?.python && data.python.reachable === false ? (
        <div className={styles.warning} role="status">
          <XCircle size={16} aria-hidden="true" />
          <span>
            Python service check is unavailable. {data.python.error || 'Deploy the latest Python service and try again.'}
          </span>
        </div>
      ) : null}

      {serviceGroups.map((service) => (
        <div key={service.id} className={styles.service}>
          <div className={styles.serviceHeader}>
            <h3 className={styles.serviceTitle}>{service.title}</h3>
            <span className={styles.serviceSubtitle}>{service.subtitle}</span>
          </div>
          {service.groups.length === 0 ? (
            <p className={styles.empty}>No checks returned for this service.</p>
          ) : (
            service.groups.map((group) => (
              <div key={`${service.id}-${group.label}`} className={styles.group}>
                <h4 className={styles.groupTitle}>{group.label}</h4>
                <div className={styles.tableWrap}>
                  <table className={styles.table}>
                    <thead>
                      <tr>
                        <th scope="col">Variable</th>
                        <th scope="col">Required</th>
                        <th scope="col">True / False</th>
                        <th scope="col">Source</th>
                        <th scope="col">Note</th>
                      </tr>
                    </thead>
                    <tbody>
                      {group.rows.map((check) => (
                        <tr key={`${service.id}-${check.key}`} data-ok={check.ok ? 'true' : 'false'}>
                          <td className={styles.variable}>
                            <code>{check.key}</code>
                            {check.aliases?.length ? (
                              <span className={styles.aliases}>or {check.aliases.join(' / ')}</span>
                            ) : null}
                          </td>
                          <td>{check.required ? 'Yes' : 'No'}</td>
                          <td>
                            <span className={styles.status} data-ok={check.ok ? 'true' : 'false'}>
                              {check.ok ? (
                                <CheckCircle2 size={14} aria-hidden="true" />
                              ) : (
                                <XCircle size={14} aria-hidden="true" />
                              )}
                              {statusLabel(check)}
                            </span>
                          </td>
                          <td className={styles.source} data-source={check.source}>
                            {check.source === 'set' ? 'Set' : check.source === 'default' ? 'Default' : 'Missing'}
                          </td>
                          <td className={styles.hint}>{check.hint || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ))
          )}
        </div>
      ))}
    </section>
  );
}
