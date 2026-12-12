import { useCallback } from 'react';
import { apiRequest, clearSession } from '../api.js';

/**
 * The sign-out every page uses: end the server session, clear the local one,
 * then leave for the landing page.
 *
 * Pass the router's `navigate` when the page has one; without it the browser
 * does a full reload, which also resets any cached screen state.
 */
export function useSignOut(navigate) {
  return useCallback(async () => {
    try {
      await apiRequest('/auth/logout', { method: 'POST' });
    } catch {
      /* the local session is cleared either way */
    }
    clearSession();
    if (navigate) navigate('/');
    else window.location.assign('/');
  }, [navigate]);
}

export default useSignOut;
