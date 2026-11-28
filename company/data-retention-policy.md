# Dulcy Media LLC: Data Retention and Disposal Policy

**Owner:** Alexander Woung (Managing Member) · **Effective:** 2026-11-28 · **Review:** every 12 months, and when a law, a vendor contract or the system changes.

## 1. Scope
This policy covers financial data that Dulcy HQ (hq.dulcy.io) receives through Plaid and the credentials used to fetch it. Plaid is used only by the company owner, for his own accounts. It sits alongside Dulcy's Information Security Policy.

## 2. Principles
- **Minimum data:** HQ requests only balances, liabilities (card statements, due dates) and transactions. It never requests data for money movement.
- **Keep it no longer than needed** to show it to the owner.
- **Delete on request** and when a connection is removed.

## 3. What is kept, and for how long

| Data | Where | How long | How it is disposed of |
|---|---|---|---|
| Account data from Plaid (balances, liabilities, transactions, account names and masks) | Server memory only. Never written to disk, the database or logs | At most **1 hour** (cache) | Discarded when the cache expires, the connection is removed, or the service restarts |
| Plaid access token (one per linked login) | Database, encrypted with AES-256-GCM | Until the owner removes the connection (a connection that stops working is removed by the owner when HQ flags it) | Token revoked at Plaid (`/item/remove`) and the row deleted |
| Institution name of a linked login | Database | Same as the access token | Deleted with the token |
| Login attempt records (HQ sign-in) | Database | 2 days | Deleted automatically |
| Inbound webhook event records | Database | 30 days | Deleted automatically |

## 4. Disposal
- **Removing a connection in HQ** (Finances → Personal → Remove) revokes it at Plaid and deletes its encrypted token at once.
- **On request** (owner request, account closure or end of use of Plaid), every Plaid connection is removed as above within **7 days**.
- **Decommissioned devices or servers:** disks are wiped or destroyed before disposal. Server volumes are deleted through the hosting provider.
- **Plaid data is never copied** to spreadsheets, email, chat or exports.

## 5. Legal compliance
Dulcy follows applicable U.S. privacy law, and honors deletion requests for data it holds. Because the only person whose data is processed is the owner, consent and deletion requests come from, and are carried out by, the owner.

## 6. Review
The owner reviews this policy every 12 months and after any security incident, and records changes in the company decisions log.
