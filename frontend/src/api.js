const configuredApiUrl = String(import.meta.env.VITE_API_URL || '').trim();
const localApiUrl = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(configuredApiUrl);
// Production builds served by the Node service must use the same origin even
// when VITE_API_URL is missing or still points at a developer machine.
const fallbackApiUrl = import.meta.env.DEV ? 'http://localhost:5000/api' : '/api';
const API_URL = (configuredApiUrl && !(import.meta.env.PROD && localApiUrl) ? configuredApiUrl : fallbackApiUrl).replace(
  /\/+$/,
  ''
);

const TOKEN_KEY = 'metabolic-city-token';
const USER_KEY = 'metabolic-city-user';

export { API_URL, TOKEN_KEY, USER_KEY };

export function getToken() {
  return sessionStorage.getItem(TOKEN_KEY);
}

export function getStoredUser() {
  try {
    return JSON.parse(sessionStorage.getItem(USER_KEY) || '{}');
  } catch {
    return {};
  }
}

export function setSession(token, user) {
  sessionStorage.setItem(TOKEN_KEY, token);
  sessionStorage.setItem(USER_KEY, JSON.stringify(user));
}

export function clearSession() {
  sessionStorage.removeItem(TOKEN_KEY);
  sessionStorage.removeItem(USER_KEY);
}

export function isAuthenticated() {
  return Boolean(getToken());
}

const canRefreshFor = (path, options) =>
  !options._retried && !path.startsWith('/auth/refresh') && !path.startsWith('/auth/login') && !path.startsWith('/auth/signup');

export async function apiRequest(path, options = {}) {
  const { auth = true, ...rest } = options;
  const headers = { ...(options.headers || {}) };
  if (options.body && typeof options.body === 'object') {
    headers['Content-Type'] = 'application/json';
  }

  // `auth: false` is for public endpoints: no token is attached and a 401
  // never clears the session.
  if (auth) {
    const token = getToken();
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
  }

  const response = await fetch(`${API_URL}${path}`, {
    ...rest,
    headers,
    credentials: 'include',
    body: options.body && typeof options.body === 'object' ? JSON.stringify(options.body) : options.body,
  });

  if (response.status === 401 && auth) {
    if (canRefreshFor(path, options) && getToken()) {
      // refreshAccessToken clears the session only when the server rejects the
      // refresh token. A dropped connection keeps it for the next request.
      if (await refreshAccessToken()) return apiRequest(path, { ...options, _retried: true });
    } else {
      clearSession();
    }
  }

  const contentType = response.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await response.json() : await response.text();

  if (!response.ok) {
    const message = (data && data.message) || 'Request failed.';
    const error = new Error(message);
    error.status = response.status;
    throw error;
  }

  return data;
}

async function refreshAccessToken() {
  if (!getToken()) return false;
  let refreshStatus = null;
  try {
    const refreshResponse = await fetch(`${API_URL}/auth/refresh`, { method: 'POST', credentials: 'include' });
    refreshStatus = refreshResponse.status;
    if (refreshResponse.ok) {
      const refreshed = await refreshResponse.json();
      setSession(refreshed.token, refreshed.user);
      return true;
    }
  } catch {
    // Network failure: the session may still be valid, so keep it.
  }
  if (refreshStatus === 401 || refreshStatus === 403) clearSession();
  return false;
}

/**
 * Public wrapper around the refresh flow. The server rotates the access and
 * refresh tokens on every call, so a successful refresh also extends the
 * session. Used by the "stay signed in" prompt.
 */
export async function refreshSession() {
  return refreshAccessToken();
}

async function openStream(path, retried = false) {
  const headers = { Accept: 'text/event-stream' };
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;

  const response = await fetch(`${API_URL}${path}`, { headers, credentials: 'include' });

  if (response.status === 401 && !retried) {
    const refreshed = await refreshAccessToken();
    if (!refreshed) throw new Error('Live stream session expired.');
    return openStream(path, true);
  }
  if (!response.ok) throw new Error(`Live stream unavailable (${response.status}).`);
  return response;
}

function parseSseMessage(message) {
  const lines = message.split('\n');
  const eventLine = lines.find((part) => part.startsWith('event: '));
  const dataLine = lines.find((part) => part.startsWith('data: '));
  if (!dataLine) return null;
  try {
    return {
      event: eventLine ? eventLine.slice(7).trim() : 'message',
      data: JSON.parse(dataLine.slice(6)),
    };
  } catch {
    return null;
  }
}

export async function fetchStream(path, { onMessage, signal } = {}) {
  const response = await openStream(path);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const readChunk = async () => {
    while (true) {
      if (signal?.aborted) {
        try {
          reader.cancel();
        } catch (e) {
          // Ignore cancel errors
        }
        return;
      }
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      const messages = buffer.split('\n\n');
      buffer = messages.pop() || '';
      for (const message of messages) {
        const parsed = parseSseMessage(message);
        if (parsed?.data) onMessage(parsed.data, parsed.event);
      }
    }
  };

  try {
    await readChunk();
  } catch (error) {
    if (!signal?.aborted) throw error;
  } finally {
    try {
      reader.cancel();
    } catch (e) {
      // Ignore cancel errors
    }
  }
}
