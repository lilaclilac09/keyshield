Web UI for users to store provider secrets, inspect sessions, mint scoped session tokens, and manage delegated access.

Set `VITE_SYNC_URL` to the deployed HTTPS sync worker before building a hosted dashboard. The worker must accept the dashboard's WebAuthn origin and RP ID. Existing `KEYSHIELD_SYNC_URL` and `KEYSHIELD_PUBLIC_SYNC_URL` build variables are still supported. A loopback dashboard defaults to `http://localhost:8787`; a hosted dashboard without a configured worker displays a Device Vault configuration error.
