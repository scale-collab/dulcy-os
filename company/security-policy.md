# Dulcy Media LLC: Information Security Policy

**Owner:** Alexander Woung (Managing Member) · **Effective:** 2026-11-28 · **Review:** every 12 months, and after any security incident.

## 1. Purpose and scope
This policy covers Dulcy Media LLC's internal systems: the Dulcy HQ dashboard (hq.dulcy.io), the Dulcy engine (engine.dulcy.io), its server and database, and the third-party services they connect to (Plaid, Xero, Mercury, Google Workspace, Airtable, EmailBison, Close, Slack). Plaid data is used only in Dulcy HQ, only by the owner, for his own accounts.

## 2. Roles and access
- **Owner (Alex):** the only person with full access, server access and access to financial data.
- **Team members (e.g. a VA):** HQ login with a member role. Members never see financial data (money pages and APIs return "not allowed" for members).
- Access is granted per person, only as needed, and removed the same day someone leaves.
- Server administration (SSH) is limited to the owner.

## 3. Authentication
- HQ logins: email + password stored only as a salted **scrypt** hash, or Google sign-in for existing users.
- Sessions: random IDs in **HttpOnly, Secure, SameSite=Strict** cookies; only a hash of the session ID is stored.
- Failed logins are **rate limited** per email and per IP address, and every attempt is logged.
- **Multi-factor authentication** is required on the owner's accounts for Google, Plaid, GitHub, the domain/DNS provider and banks.
- When MONEY_REQUIRES_GOOGLE is on, financial pages require Google sign-in, protected by Google 2-step verification.

## 4. Data protection
- All traffic uses **HTTPS (TLS)**.
- **Secrets** (API keys, tokens) live only in the server's environment file (file permission 600), never in source code, chat, logs or the dashboard. Backups of that file are also permission 600.
- **Plaid access tokens** and webhook secrets are encrypted at rest with **AES-256-GCM** in the database (key derived from a server secret with HKDF). They are never logged, returned or displayed.
- Financial data from Plaid is **read-only** (balances, liabilities, transactions). Dulcy cannot move money through Plaid. Balances are cached for at most one hour.
- Web pages use a strict Content-Security-Policy; write requests must come from the same site.

## 5. Change control and monitoring
- Code changes go through version control (GitHub) with automated tests before deploy.
- Changes to live systems need the owner's explicit approval, and each is written to an activity log.
- The engine's error monitor (Riley) reports failures to the owner the moment they happen.

## 6. Vendors
Third-party services are chosen for their own security programs (e.g. SOC 2 where available) and given the minimum access needed. Unused integrations and keys are removed.

## 7. Incident response
If a key, account or device may be compromised: (1) revoke or rotate the affected keys and sessions at once, (2) disconnect affected Plaid connections, (3) review the activity and login logs, (4) notify affected parties (including Plaid) without undue delay and within any time required by law or contract, (5) record what happened and what was changed.

## 8. Data retention and deletion
Financial data is kept only as long as needed to show it. Removing a connection in HQ ends it at Plaid and deletes its stored token. On request or account closure, connected financial data is deleted.

## 9. Devices
The owner's devices use full-disk encryption, a screen lock and automatic OS updates.
