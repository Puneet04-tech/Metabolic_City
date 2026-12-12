/**
 * The municipalities this build knows, by code.
 *
 * The codes arrive in two families (CITY-MP-* and CITY-IND-*) and both name the
 * same municipalities. Every screen that groups or labels a city goes through
 * here, so the city picker never shows one city twice.
 */

export const CITY_NAMES = {
  'CITY-MP-BPL': 'Bhopal',
  'CITY-MP-SHR': 'Sehore',
  'CITY-MP-IDR': 'Indore',
  'CITY-MP-AST': 'Ashta',
  'CITY-IND-BPL8': 'Bhopal',
  'CITY-IND-INR6': 'Indore',
  'CITY-IND-SHR4': 'Sehore',
  'CITY-IND-AST4': 'Ashta',
};

const CITY_ALIASES = {
  'CITY-IND-BPL8': 'CITY-MP-BPL',
  'CITY-IND-INR6': 'CITY-MP-IDR',
  'CITY-IND-SHR4': 'CITY-MP-SHR',
  'CITY-IND-AST4': 'CITY-MP-AST',
};

/** The code that names the municipality, so both families group together. */
export const canonicalCity = (code) => CITY_ALIASES[code] || code || '';

/** The municipality name, then the raw code, then the caller's fallback. */
export const cityName = (code, fallback = '') => CITY_NAMES[canonicalCity(code)] || code || fallback;
