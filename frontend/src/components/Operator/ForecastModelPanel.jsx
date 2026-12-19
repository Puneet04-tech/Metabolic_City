import styles from './ForecastModelPanel.module.css';

const mae = (value) => Number(value).toFixed(3);
const isFiniteValue = (value) =>
  value !== null && value !== undefined && Number.isFinite(Number(value));

function gainLabel(modelMae, baseMae) {
  if (!isFiniteValue(modelMae) || !isFiniteValue(baseMae)) return '';
  const model = Number(modelMae);
  const base = Number(baseMae);
  if (base <= 0) return '';
  const gain = ((base - model) / base) * 100;
  const sign = gain >= 0 ? '+' : '';
  return ` · ${sign}${gain.toFixed(1)}% gain`;
}

function formatDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

/**
 * What the forecast model is, and how well it has done so far.
 *
 * The live score only exists once a forecast horizon has matured. The
 * historical persistence score is a benchmark from stored cell history, not a
 * disguised version of the live model, so the two are shown separately.
 */
export default function ForecastModelPanel({ accuracy }) {
  if (!accuracy) return null;

  const live = Number(accuracy.samples) || 0;
  const baseline = accuracy.historicalBaseline;
  const baselineSamples = Number(baseline?.samples) || 0;
  const calibration = accuracy.calibration;
  const calibrationSamples = Number(calibration?.samples) || 0;
  const changedShare = Number(baseline?.changedShare);
  const changedLabel = Number.isFinite(changedShare)
    ? ` · ${Math.round(changedShare * 100)}% changed`
    : '';
  const architecture =
    calibration?.modelType === 'mlp' && calibration?.hiddenUnits?.length
      ? `6->${calibration.hiddenUnits.join('->')}->1`
      : calibration?.modelType === 'mlp'
        ? null
        : 'linear ridge';
  const hasTestMetrics = isFiniteValue(calibration?.testMae);
  const hasTestGate =
    hasTestMetrics &&
    isFiniteValue(calibration?.baselineTestMae) &&
    Number(calibration?.baselineTestMae) > 0;
  const trainedDate = formatDate(calibration?.trainedAt);
  const daysOld = calibration?.trainedAt
    ? Math.floor((Date.now() - new Date(calibration.trainedAt).getTime()) / 86400000)
    : null;
  const staleModel = Number.isFinite(daysOld) && daysOld > 7;
  const counts = calibration
    ? [
        Number(calibration.trainSampleCount) > 0 ? `${calibration.trainSampleCount} train` : null,
        Number(calibration.validationSampleCount) > 0 ? `${calibration.validationSampleCount} validation` : null,
        Number(calibration.testSampleCount) > 0 ? `${calibration.testSampleCount} test` : null,
      ].filter(Boolean)
    : [];

  return (
    <section className={styles.panel} aria-label="Forecast model status">
      <div className={styles.heading}>
        <span className={styles.label}>Forecast model</span>
        <span className={styles.model}>{accuracy.modelVersion}</span>
      </div>
      <div className={styles.metrics}>
        <span>
          Live:{' '}
          <strong>{live ? `${accuracy.mae.toFixed(2)} MAE · ${live} points` : 'awaiting first horizon'}</strong>
        </span>
        <span>
          Historical persistence:{' '}
          <strong>
            {baselineSamples
              ? `${Number(baseline.mae).toFixed(2)} MAE · ${baselineSamples} pairs${changedLabel}`
              : 'no history'}
          </strong>
        </span>
        {calibration && calibrationSamples ? (
          <>
            <span>
              {calibration.modelType === 'mlp' ? 'Trained neural net' : 'Trained calibration'}:{' '}
              <strong>
                {calibrationSamples} verified points
                {calibration.snapshotCount ? ` · ${calibration.snapshotCount} snapshots` : ''}
              </strong>
            </span>
            <span>
              Validation:{' '}
              <strong>
                {isFiniteValue(calibration.validationMae) ? mae(calibration.validationMae) : 'n/a'} MAE
                {isFiniteValue(calibration.baselineValidationMae)
                  ? ` vs base ${mae(calibration.baselineValidationMae)}${gainLabel(
                      calibration.validationMae,
                      calibration.baselineValidationMae
                    )}`
                  : ''}
              </strong>
            </span>
            <span>
              Test:{' '}
              <strong>
                {hasTestMetrics
                  ? `${mae(calibration.testMae)} MAE${
                      isFiniteValue(calibration.baselineTestMae)
                        ? ` vs base ${mae(calibration.baselineTestMae)}${gainLabel(
                            calibration.testMae,
                            calibration.baselineTestMae
                          )}`
                        : ''
                    }`
                  : 'not measured (trained before the test gate)'}
              </strong>
            </span>
            <span className={styles.details}>
              {architecture ? `${architecture}` : null}
              {calibration.loss ? ` · ${calibration.loss} loss` : ''}
              {calibration.alpha != null ? ` · alpha ${Number(calibration.alpha).toFixed(3)}` : ''}
              {counts.length ? ` · ${counts.join(' / ')}` : ''}
              {trainedDate ? ` · trained ${trainedDate}` : ''}
            </span>
          </>
        ) : null}
      </div>
      {calibration && !hasTestGate ? (
        <p className={styles.warn}>
          The active model has no passing test-window result. Retrain when enough verified data is
          available.
        </p>
      ) : null}
      {calibration && staleModel ? (
        <p className={styles.warn}>
          This model is {daysOld} days old. Retrain when new verified data is available.
        </p>
      ) : null}
      <p className={styles.note}>
        Live score compares each published point with the next cell observation. The historical
        number is a persistence baseline from stored history, not the live model.
        {baselineSamples && changedShare === 0
          ? ' Stored history did not move between samples, so this baseline scores zero error without proving forecast skill.'
          : ''}
      </p>
    </section>
  );
}
