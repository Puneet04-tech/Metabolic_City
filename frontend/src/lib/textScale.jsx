import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';

const STORAGE_KEY = 'mc-text-scale';

export const TEXT_SCALES = ['default', 'large', 'largest'];

const TextScaleContext = createContext({
  scale: 'default',
  setScale: () => {},
});

const readInitialScale = () => {
  if (typeof window === 'undefined') return 'default';
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (TEXT_SCALES.includes(stored)) return stored;
    const attribute = document.documentElement.dataset.textScale;
    if (TEXT_SCALES.includes(attribute)) return attribute;
  } catch {
    /* private browsing can block storage */
  }
  return 'default';
};

/**
 * Reader text size. The value becomes `data-text-scale` on the root element,
 * which scales the type tokens only — no zoom, no transform, no layout reflow.
 */
export function TextScaleProvider({ children }) {
  const [scale, setScale] = useState(readInitialScale);

  useEffect(() => {
    document.documentElement.dataset.textScale = scale;
    try {
      window.localStorage.setItem(STORAGE_KEY, scale);
    } catch {
      /* the size still applies for this session */
    }
  }, [scale]);

  const setScaleSafe = useCallback((next) => {
    if (TEXT_SCALES.includes(next)) setScale(next);
  }, []);

  const value = useMemo(() => ({ scale, setScale: setScaleSafe }), [scale, setScaleSafe]);

  return <TextScaleContext.Provider value={value}>{children}</TextScaleContext.Provider>;
}

export const useTextScale = () => useContext(TextScaleContext);
