import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { apiRequest, clearSession, setSession } from '../api.js';

/**
 * SSO callback landing page. The backend redirects here with a one-time
 * access token. We store it, load the user profile, and open the role home.
 */
export default function SsoCallback() {
  const navigate = useNavigate();
  const [error, setError] = useState(null);

  useEffect(() => {
    let cancelled = false;

    async function finish() {
      const params = new URLSearchParams(window.location.search);
      const token = params.get('token');
      if (!token) {
        setError('SSO sign-in did not return a token.');
        return;
      }
      setSession(token, {});
      try {
        const data = await apiRequest('/auth/me');
        if (cancelled) return;
        const user = data.user || {};
        setSession(token, user);
        const role = String(user.role || '').toLowerCase();
        const fallback = role === 'field_crew' ? '/field' : role === 'administrator' ? '/admin' : '/operator';
        navigate(fallback, { replace: true });
      } catch (requestError) {
        clearSession();
        if (cancelled) return;
        setError(requestError.message || 'SSO sign-in failed.');
      }
    }

    finish();
    return () => {
      cancelled = true;
    };
  }, [navigate]);

  return (
    <main className="page-shell">
      <section className="auth-card" role="status">
        {error ? (
          <>
            <h1>SSO sign-in failed</h1>
            <p>{error}</p>
            <a href="/login">Back to sign in</a>
          </>
        ) : (
          <p>Completing municipal SSO sign-in…</p>
        )}
      </section>
    </main>
  );
}
