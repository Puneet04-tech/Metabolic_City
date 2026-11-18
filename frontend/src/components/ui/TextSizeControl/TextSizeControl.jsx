import { useTextScale } from '../../../lib/textScale.jsx';
import { cn } from '../cn';
import styles from './TextSizeControl.module.css';

const STEPS = [
  { id: 'default', label: 'Default text size', size: 12 },
  { id: 'large', label: 'Larger text', size: 14 },
  { id: 'largest', label: 'Largest text', size: 17 },
];

/**
 * Three text sizes, larger than the last. The sizes are the same three steps
 * the type tokens understand, so every page reads them the same way.
 */
export default function TextSizeControl({ className }) {
  const { scale, setScale } = useTextScale();

  return (
    <div className={cn(styles.group, className)} role="group" aria-label="Text size">
      {STEPS.map((step) => (
        <button
          key={step.id}
          type="button"
          className={styles.button}
          style={{ fontSize: `${step.size}px` }}
          aria-label={step.label}
          aria-pressed={scale === step.id}
          title={step.label}
          onClick={() => setScale(step.id)}
        >
          A
        </button>
      ))}
    </div>
  );
}
