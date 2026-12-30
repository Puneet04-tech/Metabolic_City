import { useCallback, useMemo, useState } from 'react';
import { Copy, Plus, QrCode, Trash2 } from 'lucide-react';
import Button from '../ui/Button/Button';
import FormField from '../ui/FormField/FormField';
import Input from '../ui/Input/Input';
import Notice from '../ui/Notice/Notice';
import Select from '../ui/Select/Select';
import { useToast } from '../ui/Toast/Toast';
import { apiRequest } from '../../api.js';
import styles from './QrPanel.module.css';

const CITY_CODES = [
  { value: 'CITY-IND-BPL8', label: 'Bhopal' },
  { value: 'CITY-IND-INR6', label: 'Indore' },
  { value: 'CITY-IND-SHR4', label: 'Sehore' },
  { value: 'CITY-IND-AST4', label: 'Ashta' },
];

const emptyLocation = () => ({ locationId: '', latitude: '', longitude: '', label: '' });

export default function QrPanel({ cityCode: defaultCityCode = CITY_CODES[0].value }) {
  const { push } = useToast();
  const [cityCode, setCityCode] = useState(defaultCityCode);
  const [locations, setLocations] = useState([{ ...emptyLocation(), locationId: 'LOC-001' }]);
  const [codes, setCodes] = useState([]);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState('');

  // A municipality outside the built-in list still needs to be selectable,
  // otherwise the select would show no matching option.
  const cityOptions = useMemo(() => {
    if (CITY_CODES.some((option) => option.value === cityCode)) return CITY_CODES;
    return [...CITY_CODES, { value: cityCode, label: cityCode }];
  }, [cityCode]);

  const update = useCallback((index, field, value) => {
    setLocations((current) => current.map((location, i) => (i === index ? { ...location, [field]: value } : location)));
  }, []);

  const add = useCallback(() => {
    setLocations((current) => {
      let highest = 0;
      for (const location of current) {
        const match = /^LOC-(\d+)$/.exec(String(location.locationId).trim());
        if (match) highest = Math.max(highest, Number(match[1]));
      }
      return [
        ...current,
        { ...emptyLocation(), locationId: `LOC-${String(highest + 1).padStart(3, '0')}` },
      ];
    });
  }, []);

  const remove = useCallback((index) => {
    setLocations((current) => current.filter((_, i) => i !== index));
  }, []);

  const generate = useCallback(async () => {
    setGenerating(true);
    setError('');
    setCodes([]);

    // An empty coordinate field becomes 0 in Number(''), which would produce a
    // code for the Gulf of Guinea rather than the place the admin meant.
    const normalized = locations.map((location) => {
      const latText = String(location.latitude ?? '').trim();
      const lonText = String(location.longitude ?? '').trim();
      return {
        locationId: String(location.locationId ?? '').trim(),
        latitude: latText === '' ? NaN : Number(latText),
        longitude: lonText === '' ? NaN : Number(lonText),
        label: String(location.label ?? '').trim() || String(location.locationId ?? '').trim(),
      };
    });
    const invalid = normalized.filter(
      (location) =>
        !location.locationId ||
        !Number.isFinite(location.latitude) ||
        !Number.isFinite(location.longitude) ||
        Math.abs(location.latitude) > 90 ||
        Math.abs(location.longitude) > 180 ||
        (location.latitude === 0 && location.longitude === 0)
    );
    if (invalid.length) {
      setError(
        `Every location needs an id and valid latitude and longitude (check: ${invalid
          .map((location) => location.locationId || 'unnamed location')
          .join(', ')}).`
      );
      setGenerating(false);
      return;
    }
    const ids = normalized.map((location) => location.locationId);
    const duplicates = [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];
    if (duplicates.length) {
      setError(`Location ids must be unique (duplicate: ${duplicates.join(', ')}).`);
      setGenerating(false);
      return;
    }

    try {
      const response = await apiRequest('/v1/qr/batch-generate', {
        method: 'POST',
        body: { cityCode, locations: normalized },
      });
      setCodes(response.qrCodes || []);
      push(`${(response.qrCodes || []).length} code${(response.qrCodes || []).length === 1 ? '' : 's'} generated.`, 'success');
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setGenerating(false);
    }
  }, [cityCode, locations, push]);

  const copy = useCallback(
    async (url) => {
      try {
        await navigator.clipboard.writeText(url);
        push('Link copied.', 'success');
      } catch {
        push('The link could not be copied.', 'error');
      }
    },
    [push]
  );

  return (
    <section className={styles.panel} aria-label="QR codes">
      <header className={styles.header}>
        <h2 className={styles.title}>QR codes</h2>
        <p className={styles.description}>
          A code for each public location. Scanning it opens the citizen report form for that place, pre-filled with
          the location.
        </p>
      </header>

      {error ? (
        <Notice tone="error" title="The codes were not generated">
          {error}
        </Notice>
      ) : null}

      <div className={styles.form}>
        <FormField label="Municipality">
          {(props) => (
            <Select {...props} value={cityCode} onChange={(event) => setCityCode(event.target.value)}>
              {cityOptions.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </Select>
          )}
        </FormField>

        <ul className={styles.locations}>
          {locations.map((location, index) => (
            <li key={index} className={styles.location}>
              <Input
                aria-label={`Location id ${index + 1}`}
                placeholder="LOC-001"
                value={location.locationId}
                onChange={(event) => update(index, 'locationId', event.target.value)}
              />
              <Input
                aria-label={`Latitude for location ${index + 1}`}
                type="number"
                step="0.0001"
                placeholder="Latitude"
                value={location.latitude}
                onChange={(event) => update(index, 'latitude', event.target.value)}
              />
              <Input
                aria-label={`Longitude for location ${index + 1}`}
                type="number"
                step="0.0001"
                placeholder="Longitude"
                value={location.longitude}
                onChange={(event) => update(index, 'longitude', event.target.value)}
              />
              <Input
                aria-label={`Label for location ${index + 1}`}
                placeholder="Label"
                value={location.label}
                onChange={(event) => update(index, 'label', event.target.value)}
              />
              <Button
                variant="ghost"
                size="sm"
                onClick={() => remove(index)}
                disabled={locations.length === 1}
                aria-label={`Remove location ${index + 1}`}
              >
                <Trash2 size={14} aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>

        <div className={styles.actions}>
          <Button variant="secondary" size="sm" onClick={add}>
            <Plus size={14} aria-hidden="true" />
            Add location
          </Button>
          <Button variant="primary" size="sm" onClick={generate} loading={generating}>
            <QrCode size={14} aria-hidden="true" />
            Generate codes
          </Button>
        </div>
      </div>

      {codes.length ? (
        <ul className={styles.codes}>
          {codes.map((code) => (
            <li key={code.locationId} className={styles.code}>
              <img
                className={styles.codeImage}
                src={code.qrCode}
                alt={`QR code for ${code.label || code.data?.label || code.locationId}`}
                width={160}
                height={160}
              />
              <p className={styles.codeLabel}>{code.label || code.data?.label || code.locationId}</p>
              <p className={styles.codeId}>{code.locationId}</p>
              <Button variant="ghost" size="sm" onClick={() => copy(code.reportUrl)}>
                <Copy size={13} aria-hidden="true" />
                Copy report link
              </Button>
              <a className={styles.codeLink} href={code.qrCode} download={`${code.locationId}.png`}>
                Download PNG
              </a>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
