# Security Policy

## Reporting a vulnerability

Do not open a public issue for a security problem. Send a private report to the project maintainer with:

- affected route, model, or script,
- steps to reproduce,
- impact,
- any suggested fix.

Do not include real citizen data, staff data, API keys, or production database dumps in the report.

## Supported deployment

The supported topology is one Node web service and one Python intelligence service on Render, with MongoDB Atlas and mail through Brevo. SMS is disabled by policy (`SMS_PROVIDER=none`).

## Safety controls that must stay on

- Agents are advisory. Only an operator decision changes an incident to `DISPATCHED`.
- Email approval links are one-time, expiring, stored as SHA-256 hashes, and rejected after use.
- Every dispatch is recorded in `AuditLog` with actor, entity, channel, and status change.
- Staff authentication uses short-lived access tokens, refresh token rotation, login lockout, and optional MFA.
- Sensitive user fields (`email`, `phone`, `staffId`, `adminId`) and MFA secrets are encrypted at rest when `ENCRYPTION_MASTER_KEY` is set.
- `CORS_ORIGINS` must not contain `*`.
- Production must run with `NODE_ENV=production`, `SMS_PROVIDER=none`, and `WEATHER_SYNTHETIC_FALLBACK_ENABLED=false`.

## Secret handling

- Never commit `.env` files, keys, tokens, MongoDB URLs, or backup archives.
- Use Render secret environment variables with `sync:false`.
- Rotate `JWT_SECRET`, `INTELLIGENCE_ACTION_KEY`, `EMAIL_API_KEY`, `ENCRYPTION_MASTER_KEY`, and provider keys after any suspected exposure.
- Backup files must stay encrypted at rest. Restore needs the same `ENCRYPTION_MASTER_KEY` that made the backup.

## Known operational limits

- One Node instance is supported. Revoked tokens and rate limit counters are per instance.
- Real identity-provider SSO and a restore drill must be verified for each deployment.
- The system does not replace municipal emergency procedures. Operators remain responsible for field decisions.
