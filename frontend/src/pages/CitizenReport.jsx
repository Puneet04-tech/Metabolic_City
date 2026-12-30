import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { cellToLatLng } from 'h3-js';
import { CheckCircle2, CloudOff, MapPin } from 'lucide-react';
import PublicReportShell from '../components/shell/PublicReportShell/PublicReportShell';
import Button from '../components/ui/Button/Button';
import FormField from '../components/ui/FormField/FormField';
import Notice from '../components/ui/Notice/Notice';
import Select from '../components/ui/Select/Select';
import Textarea from '../components/ui/Textarea/Textarea';
import { apiRequest } from '../api.js';
import { useOnlineStatus } from '../lib/useOnlineStatus.js';
import styles from './CitizenReport.module.css';

// These values are the TelemetryEvent category enum: the API rejects anything
// else, so the labels are the only thing that should differ from the schema.
const CATEGORIES = [
  { value: 'WATERLOGGING', label: 'Flooding and waterlogging' },
  { value: 'TRAFFIC_JAM', label: 'Traffic jam' },
  { value: 'ROAD_BLOCK', label: 'Road blocked or closed' },
  { value: 'FALLEN_TREE', label: 'Fallen tree' },
  { value: 'OPEN_MANHOLE', label: 'Open manhole or missing cover' },
  { value: 'POWER_HAZARD', label: 'Electrical or power hazard' },
  { value: 'STRUCTURAL_DAMAGE', label: 'Damaged road, drain or structure' },
  { value: 'GENERAL_HAZARD', label: 'Other hazard' },
];

/**
 * The report needs coordinates. New codes carry them; older codes carry only
 * an H3 index, whose cell centre is close enough for a street-level report.
 */
function resolveCoordinates(location, qrData) {
  if (location) return location;

  const lat = Number(qrData?.latitude);
  const lon = Number(qrData?.longitude);
  if (Number.isFinite(lat) && Number.isFinite(lon)) return { latitude: lat, longitude: lon };

  if (qrData?.h3Index) {
    try {
      const [cellLat, cellLon] = cellToLatLng(qrData.h3Index);
      return { latitude: cellLat, longitude: cellLon };
    } catch {
      return null;
    }
  }

  return null;
}

const URGENCY = [
  { value: 'low', label: 'Low — can be addressed within a week' },
  { value: 'medium', label: 'Medium — should be addressed within 48 hours' },
  { value: 'high', label: 'High — urgent, needs attention now' },
  { value: 'critical', label: 'Critical — emergency situation' },
];

/**
 * The public, QR-scoped report. No account, no app bar, no sign-out.
 */
export default function CitizenReport() {
  const [searchParams] = useSearchParams();
  const [qrData, setQrData] = useState(null);
  const [reportText, setReportText] = useState('');
  const [category, setCategory] = useState('GENERAL_HAZARD');
  const [urgency, setUrgency] = useState('medium');
  const [location, setLocation] = useState(null);
  const [locating, setLocating] = useState(false);
  const [locateError, setLocateError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState(false);
  const offline = !useOnlineStatus();

  useEffect(() => {
    const data = searchParams.get('data');
    if (!data) {
      setError('This link is missing its location code. Please scan a valid code.');
      return;
    }
    // URLSearchParams has already decoded the value. Parse it directly first,
    // so a label with a literal percent sign is not decoded a second time.
    try {
      setQrData(JSON.parse(data));
    } catch {
      try {
        setQrData(JSON.parse(decodeURIComponent(data)));
      } catch {
        setError('This link could not be read. Please scan a valid code.');
      }
    }
  }, [searchParams]);

  // The device position is only requested when the citizen asks for it. The
  // QR code already carries the location of the report.
  const useMyPosition = () => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      setLocateError('This device cannot report a position.');
      return;
    }
    setLocating(true);
    setLocateError('');
    navigator.geolocation.getCurrentPosition(
      (position) => {
        setLocation({ latitude: position.coords.latitude, longitude: position.coords.longitude });
        setLocating(false);
      },
      () => {
        setLocateError('Your position could not be read. The report will use the place on the code.');
        setLocating(false);
      },
      { enableHighAccuracy: false, timeout: 10000 }
    );
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (!reportText.trim()) {
      setError('Please describe the problem.');
      return;
    }

    const coordinates = resolveCoordinates(location, qrData);
    if (!coordinates) {
      setError('This code does not include a usable location. Use your current position and try again.');
      return;
    }

    setSubmitting(true);
    setError('');

    const reportData = {
      sourceType: 'citizen',
      latitude: coordinates.latitude,
      longitude: coordinates.longitude,
      observedAt: new Date().toISOString(),
      reportText,
      category,
      urgency,
      locationId: qrData?.locationId,
      cityCode: qrData?.cityCode,
      h3Index: qrData?.h3Index,
      senderId: `citizen-${Date.now()}`,
    };

    try {
      // Public endpoint: no session is attached and no token is refreshed.
      await apiRequest('/v1/telemetry/citizen', { method: 'POST', body: reportData, auth: false });
      setSuccess(true);
      setReportText('');
    } catch (requestError) {
      setError(
        requestError.status
          ? requestError.message
          : 'The report could not be sent. Check your connection and try again.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  if (success) {
    return (
      <PublicReportShell title="Report received" description="Thank you — the municipal operations team has your report.">
        <div className={styles.success}>
          <CheckCircle2 className={styles.successIcon} size={28} aria-hidden="true" />
          <p className={styles.successText}>
            {qrData?.locationId ? `Reference ${qrData.locationId}. ` : ''}
            Your report is in the queue for review.
          </p>
        </div>
      </PublicReportShell>
    );
  }

  return (
    <PublicReportShell
      title="Report a problem"
      description="Tell the municipality what you have found. The report goes to the operations team for the area."
    >
      {offline ? (
        <Notice tone="warning" title="You are offline">
          The report cannot be sent until the connection returns.
        </Notice>
      ) : null}

      {error ? (
        <Notice tone="error" title="Report not sent">
          {error}
        </Notice>
      ) : null}

      {qrData ? (
        <section className={styles.location} aria-label="Location">
          <h2 className={styles.sectionTitle}>Location</h2>
          <dl className={styles.facts}>
            {qrData.locationId ? (
              <div className={styles.fact}>
                <dt>Location</dt>
                <dd>{qrData.locationId}</dd>
              </div>
            ) : null}
            {qrData.cityCode ? (
              <div className={styles.fact}>
                <dt>City</dt>
                <dd>{qrData.cityCode}</dd>
              </div>
            ) : null}
            {qrData.label ? (
              <div className={styles.fact}>
                <dt>Place</dt>
                <dd>{qrData.label}</dd>
              </div>
            ) : null}
            {location ? (
              <div className={styles.fact}>
                <dt>Your position</dt>
                <dd className={styles.mono}>
                  <MapPin size={12} aria-hidden="true" />
                  {location.latitude.toFixed(5)}, {location.longitude.toFixed(5)}
                </dd>
              </div>
            ) : null}
          </dl>

          <div className={styles.position}>
            <Button variant="secondary" size="sm" onClick={useMyPosition} loading={locating}>
              <MapPin size={13} aria-hidden="true" />
              {location ? 'Update my position' : 'Use my current position'}
            </Button>
            {locateError ? (
              <p className={styles.positionError} role="status">
                {locateError}
              </p>
            ) : null}
          </div>
        </section>
      ) : null}

      <form className={styles.form} onSubmit={handleSubmit} noValidate>
        <FormField label="What kind of problem is it?" required>
          {(props) => (
            <Select {...props} value={category} onChange={(event) => setCategory(event.target.value)}>
              {CATEGORIES.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </Select>
          )}
        </FormField>

        <FormField label="How urgent is it?" required>
          {(props) => (
            <Select {...props} value={urgency} onChange={(event) => setUrgency(event.target.value)}>
              {URGENCY.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </Select>
          )}
        </FormField>

        <FormField label="Describe the problem" required>
          {(props) => (
            <Textarea
              {...props}
              value={reportText}
              onChange={(event) => setReportText(event.target.value)}
              placeholder="What is wrong, and where exactly?"
              rows={5}
            />
          )}
        </FormField>

        <Button type="submit" variant="primary" loading={submitting} disabled={submitting || offline}>
          Send report
        </Button>
      </form>

      <p className={styles.note}>
        For emergencies, call the municipal hotline directly. Reports are reviewed by the operations team for the
        area.
      </p>
    </PublicReportShell>
  );
}
