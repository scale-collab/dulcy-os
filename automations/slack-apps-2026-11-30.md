# Slack apps in use (read-only audit, 2026-11-30 ET)

| App (bot user) | Used by | Keep? |
|---|---|---|
| Dulcy Agents (U0CLGF8DW1H) | the engine (`SLACK_BOT_TOKEN`) | Keep |
| Dulcy Assistant (U08T5HSD5HP) | ~20 active n8n workflows (n8n Slack bot-token credential) | Keep until n8n moves to Dulcy Agents |
| App behind n8n Slack OAuth2 (acts as Alex) | Onboarding Pt1 create + invite, EB Disconnected Emails, Slack Interaction, Client Closed Deal (Internal) | Keep until identified (n8n → Credentials → Client ID) |
| App owning the token typed into Onboarding Pt1 "invite slack email" | Slack Connect invite to the client | Keep until identified; rotate the token into an n8n credential |
| Jarvis "alexanderjarvis" (U0C7QSEKA3F) | posts in client channels (send.dulcy.io links, 11-13 / 11-23); invited by onboarding | Keep until its source is found |
| jarvis (U0B6A55EQLQ) | last post 2026-06-14; only an inactive Make scenario | Likely remove |
| Demo App (U07MP1R6PAN) | never posted; invited by onboarding | Remove after taking it out of the onboarding invite list |
| 3rd Jarvis | not found | Check Slack → Manage apps |
| Make (U0830GGANA1) | 7 active Make scenarios (connections 3736690, 3738270) | Keep |
| Airtable | 9 Airtable automations (Send to Slack) | Keep |

Unused Make connections: 4478141 "dulcy assistant " (0 scenarios) can go; 3738271 after inactive 2503711, 3242029, 4480417 are deleted.

Removing an app: uninstall first (Slack → Manage apps; reversible), watch n8n/Make errors 7 days, then delete at api.slack.com/apps.

New client channels: Riley card adds U0CLGF8DW1H (Dulcy Agents) to Onboarding Pt1 "Invite a user to a channel" and drops demo_app. Existing client channels: `/invite @Dulcy Agents` once each. Dulcy Agents needs `groups:history` for private channels.
