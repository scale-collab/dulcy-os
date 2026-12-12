-- Dulcy lead engine schema. Safe to run more than once.

-- One job = one Airtable button press (e.g. "verify this lead list").
CREATE TABLE IF NOT EXISTS jobs (
  id            BIGSERIAL PRIMARY KEY,
  kind          TEXT NOT NULL,            -- stage name, e.g. 'leadlist.verify'
  record_id     TEXT NOT NULL,            -- Airtable record the job is about
  client_id     TEXT,                     -- Airtable Workspace IDs record (optional)
  input         JSONB NOT NULL DEFAULT '{}',
  status        TEXT NOT NULL DEFAULT 'queued'
                CHECK (status IN ('queued','running','succeeded','failed','needs_review','cancelled')),
  attempts      INT NOT NULL DEFAULT 0,
  max_attempts  INT NOT NULL DEFAULT 3,
  lease_owner   TEXT,
  lease_until   TIMESTAMPTZ,
  run_after     TIMESTAMPTZ NOT NULL DEFAULT now(),
  deadline_at   TIMESTAMPTZ,              -- hard stop for the whole job
  error         TEXT,
  result        JSONB,
  dry_run       BOOLEAN NOT NULL DEFAULT true,
  request_id    TEXT,                     -- idempotency key from the caller
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Only one active job per record and kind: a double click can't start two runs.
CREATE UNIQUE INDEX IF NOT EXISTS jobs_one_active_per_record
  ON jobs (kind, record_id) WHERE status IN ('queued','running');
-- The same request sent twice returns the same job.
CREATE UNIQUE INDEX IF NOT EXISTS jobs_request_id ON jobs (request_id) WHERE request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS jobs_claimable ON jobs (status, run_after);
-- Latest progress line while a job waits (e.g. "MillionVerifier 40% complete").
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS progress TEXT;

-- A step is a checkpoint inside a job. A finished step is never run again.
CREATE TABLE IF NOT EXISTS steps (
  job_id      BIGINT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  step_key    TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('running','done','failed')),
  output      JSONB,
  error       TEXT,
  attempts    INT NOT NULL DEFAULT 0,
  started_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  PRIMARY KEY (job_id, step_key)
);

-- A receipt is written BEFORE every paid call, so the engine never pays twice.
-- 'pending' with no answer = outcome unclear: never retried automatically.
CREATE TABLE IF NOT EXISTS receipts (
  receipt_key  TEXT PRIMARY KEY,          -- job id + step + call identity
  job_id       BIGINT REFERENCES jobs(id) ON DELETE SET NULL,
  provider     TEXT NOT NULL,             -- e.g. 'millionverifier'
  units        NUMERIC NOT NULL DEFAULT 0,-- credits/rows this call may spend
  status       TEXT NOT NULL CHECK (status IN ('pending','done','failed','dry_run')),
  response     JSONB,
  error        TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS receipts_provider_day ON receipts (provider, created_at);

-- Everything that happens, for debugging and the status page.
CREATE TABLE IF NOT EXISTS events (
  id         BIGSERIAL PRIMARY KEY,
  job_id     BIGINT REFERENCES jobs(id) ON DELETE CASCADE,
  level      TEXT NOT NULL CHECK (level IN ('info','warn','error')),
  message    TEXT NOT NULL,
  data       JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS events_job ON events (job_id, id);

-- Lead-list companies: the engine's master copy (Google Sheets is only a view of it).
-- One row per company per lead list; batch 0 = the sample, 1.. = expansion batches.
CREATE TABLE IF NOT EXISTS lead_companies (
  list_id     TEXT NOT NULL,              -- Airtable Lead List record
  domain      TEXT NOT NULL,
  tier        TEXT NOT NULL CHECK (tier IN ('Tier 1','Tier 2','Cut')),
  reasons     JSONB NOT NULL DEFAULT '[]',
  signals     JSONB NOT NULL DEFAULT '[]',
  data        JSONB NOT NULL,             -- the company fields the fit check read
  batch       INT NOT NULL,
  seq         BIGSERIAL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (list_id, domain)
);
CREATE INDEX IF NOT EXISTS lead_companies_batch ON lead_companies (list_id, batch, seq);

-- Where each list is mirrored in Google Sheets, and which batches are already written.
CREATE TABLE IF NOT EXISTS lead_list_sheets (
  list_id           TEXT NOT NULL,
  kind              TEXT NOT NULL,        -- 'companies' (later: 'contacts', 'final')
  sheet_id          TEXT NOT NULL,
  tab               TEXT NOT NULL,
  mirrored_batches  INT[] NOT NULL DEFAULT '{}',
  PRIMARY KEY (list_id, kind)
);

-- One profile per lead list: who the list is for (from thesis + client context + plan).
CREATE TABLE IF NOT EXISTS lead_list_profiles (
  list_id      TEXT PRIMARY KEY,
  profile      JSONB NOT NULL,
  inputs_hash  TEXT NOT NULL,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- AI company fit answers (Alex 2026-12-09, leadlist/aiFit.ts): one per (brief, domain). A re-run or a grown list
-- only asks about companies not checked for this brief; a changed thesis / client context is a new brief.
CREATE TABLE IF NOT EXISTS lead_company_fit (
  brief_hash  TEXT NOT NULL,
  domain      TEXT NOT NULL,
  tier        TEXT NOT NULL,
  reason      TEXT NOT NULL DEFAULT '',
  model       TEXT NOT NULL DEFAULT '',
  checked_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (brief_hash, domain)
);
-- Homepage text DiscoLike holds for a domain (GET /v1/extract), kept so it is never pulled twice ('' = none). 2026-12-09.
CREATE TABLE IF NOT EXISTS lead_company_text (domain TEXT PRIMARY KEY, text TEXT NOT NULL DEFAULT '', fetched_at TIMESTAMPTZ NOT NULL DEFAULT now());

-- Lead-list contacts (master copy; the sheet's Contacts tab is a view). One row per email.
CREATE TABLE IF NOT EXISTS lead_contacts (
  list_id     TEXT NOT NULL,
  email       TEXT NOT NULL,
  domain      TEXT NOT NULL,
  tier        TEXT NOT NULL CHECK (tier IN ('Tier 1','Tier 2','Cut')),
  reasons     JSONB NOT NULL DEFAULT '[]',
  signals     JSONB NOT NULL DEFAULT '[]',
  data        JSONB NOT NULL,
  batch       INT NOT NULL,
  seq         BIGSERIAL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (list_id, email)
);
CREATE INDEX IF NOT EXISTS lead_contacts_batch ON lead_contacts (list_id, batch, seq);
-- SEG filter (Alex 2026-11-30; leadlist/segFilter.ts): the contact's mail system (SEG Providers words, '' = unknown)
-- and, when the list's SEG Rule cut it, the provider it was cut for. A SEG cut is kept apart from the fit tier, so
-- changing SEG Rule back puts the contact back as it was. Contacts (Cut) shows it as "SEG excluded: <provider>".
ALTER TABLE lead_contacts ADD COLUMN IF NOT EXISTS mail_provider TEXT;
ALTER TABLE lead_contacts ADD COLUMN IF NOT EXISTS seg_cut TEXT;
-- MX answers per domain (ok / none only; a failed lookup is asked again). Shared by every list.
CREATE TABLE IF NOT EXISTS mx_cache (
  domain      TEXT PRIMARY KEY,
  mx          TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL CHECK (status IN ('ok','none')),
  checked_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- The last SEG filter of each list (rule, providers, counts and the one-line summary HQ and Airtable show).
CREATE TABLE IF NOT EXISTS lead_list_seg (
  list_id     TEXT PRIMARY KEY,
  rule        TEXT NOT NULL DEFAULT '',
  providers   JSONB NOT NULL DEFAULT '[]',
  report      JSONB NOT NULL,
  line        TEXT NOT NULL DEFAULT '',
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Which companies were already searched for contacts (a re-run only searches new ones).
CREATE TABLE IF NOT EXISTS lead_contact_domains (
  list_id     TEXT NOT NULL,
  domain      TEXT NOT NULL,
  batch       INT NOT NULL,
  found       INT NOT NULL DEFAULT 0,
  PRIMARY KEY (list_id, domain)
);
-- When ContraGen last looked at a company (NULL = never): a company gets one ContraGen pass.
ALTER TABLE lead_contact_domains ADD COLUMN IF NOT EXISTS contragen_at TIMESTAMPTZ;
-- When the second contact search (max coverage) looked at a company (NULL = never): once per company.
ALTER TABLE lead_contact_domains ADD COLUMN IF NOT EXISTS second_pass_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS lead_contact_profiles (
  list_id      TEXT PRIMARY KEY,
  profile      JSONB NOT NULL,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Jobs queued from an Airtable button (Engine Action), and what was last written back.
CREATE TABLE IF NOT EXISTS airtable_jobs (
  job_id      BIGINT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
  record_id   TEXT NOT NULL,
  action      TEXT NOT NULL,
  written     TEXT,                    -- last state written to the record (state|progress)
  finished    BOOLEAN NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Build Campaign: the Campaigns record a job writes to, its output, and the button press it belongs to.
ALTER TABLE airtable_jobs ADD COLUMN IF NOT EXISTS target_table  TEXT;
ALTER TABLE airtable_jobs ADD COLUMN IF NOT EXISTS target_record TEXT;
ALTER TABLE airtable_jobs ADD COLUMN IF NOT EXISTS parent_record TEXT;
ALTER TABLE airtable_jobs ADD COLUMN IF NOT EXISTS output        TEXT;
ALTER TABLE airtable_jobs ADD COLUMN IF NOT EXISTS press         TEXT;
-- Campaign Center: the Campaigns record whose Engine Action was pressed (its Engine Status/Message show the result).
ALTER TABLE airtable_jobs ADD COLUMN IF NOT EXISTS campaign_record TEXT;

-- LeadMagic email-finder results per person (first|last|domain) of a list: a person is looked
-- up once, never paid twice (old n8n: each identity attempted once).
CREATE TABLE IF NOT EXISTS lead_lm_results (
  list_id     TEXT NOT NULL,
  key         TEXT NOT NULL,
  verdict     TEXT NOT NULL CHECK (verdict IN ('Good','Risky')),
  email       TEXT NOT NULL DEFAULT '',
  detail      TEXT NOT NULL DEFAULT '',
  job_id      TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (list_id, key)
);

-- LeadMagic bulk jobs per list (2026-11-30): which people (keys, in row order) went into which job, so a person
-- submitted once is never submitted again (even while its row is still pending), finished rows are read while the
-- job runs, and the stall timer survives retries. closed_at = the engine stopped waiting on it (finished, stalled,
-- or the time cap); a stalled / capped job is read once more (free) by a later Verify for rows that finished late.
CREATE TABLE IF NOT EXISTS lead_lm_jobs (
  list_id      TEXT NOT NULL,
  job_id       TEXT NOT NULL,
  product      TEXT NOT NULL,
  keys         TEXT[] NOT NULL,
  processed    INT NOT NULL DEFAULT 0,
  done         INT NOT NULL DEFAULT 0,
  status       TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  changed_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at    TIMESTAMPTZ,
  close_reason TEXT,
  PRIMARY KEY (list_id, job_id)
);

-- DiscoGen deep review (optional, paid): one verdict per company, so a company is never reviewed twice.
CREATE TABLE IF NOT EXISTS lead_deep_reviews (
  list_id      TEXT NOT NULL,
  domain       TEXT NOT NULL,
  verdict      TEXT NOT NULL,             -- Pass | Needs review | Fail (n8n's Deep Review Verdict)
  row          JSONB NOT NULL,            -- n8n's reviewed row (AI Company Review tab)
  task_id      TEXT,
  reviewed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (list_id, domain)
);

-- DiscoGen contact persona review (optional, paid): one verdict per contact, never reviewed twice.
CREATE TABLE IF NOT EXISTS lead_contact_reviews (
  list_id      TEXT NOT NULL,
  email        TEXT NOT NULL,
  persona_id   BIGINT,
  tier         TEXT NOT NULL,             -- n8n's Tier 1 | Tier 2 | Cut
  row          JSONB NOT NULL,            -- n8n's reviewed row (Contact Review tab)
  task_id      TEXT,
  reviewed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (list_id, email)
);
ALTER TABLE lead_contact_reviews ADD COLUMN IF NOT EXISTS prev_tier TEXT;  -- the code-fit tier before the review (for an undo)

-- Echo (inbox agent): one row per prospect reply handled (record + reply time), so a reply is drafted once.
CREATE TABLE IF NOT EXISTS sean_drafts (
  email_record TEXT NOT NULL,
  reply_at     TEXT NOT NULL,
  action       TEXT NOT NULL,
  reason       TEXT,
  decision_id  TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (email_record, reply_at)
);

-- Calendar slots Echo offered, so two prospects are never offered the same time (2026-11-24).
CREATE TABLE IF NOT EXISTS offered_slots (
  ws_rec       TEXT NOT NULL,
  slot         TEXT NOT NULL,
  email_record TEXT NOT NULL,
  offered_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (ws_rec, slot, email_record)
);

-- OAuth connections (Xero for Ledger, 2026-11-25): one row per provider. Xero rotates the refresh
-- token on every refresh, so the row is locked while refreshing (engine and CLI never race).
CREATE TABLE IF NOT EXISTS oauth_tokens (
  provider       TEXT PRIMARY KEY,
  refresh_token  TEXT,
  access_token   TEXT,
  expires_at     TIMESTAMPTZ,
  tenant_id      TEXT,
  tenant_name    TEXT,
  pending_state  TEXT,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Ledger: Slack messages already answered with a purchase yes/no (each answered once).
CREATE TABLE IF NOT EXISTS ledger_checks (
  channel     TEXT NOT NULL,
  ts          TEXT NOT NULL,
  verdict     TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (channel, ts)
);

-- Ledger reconciliation prep: one row per Mercury transaction it handled (created in Xero, found
-- already there, or asked about), so nothing is ever entered twice.
CREATE TABLE IF NOT EXISTS ledger_entries (
  mercury_id  TEXT PRIMARY KEY,
  action      TEXT NOT NULL,             -- transfer | payment | spend | exists | asked
  xero_id     TEXT,
  detail      JSONB,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Cole: one row per Fathom recording looked at (reviewed, or skipped as not a sales call), so a call is reviewed once.
CREATE TABLE IF NOT EXISTS cole_reviews (
  recording_id  TEXT PRIMARY KEY,
  kind          TEXT NOT NULL,             -- sales | client | internal | other
  title         TEXT,
  review        JSONB,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Campaign creation (Atlas, 2026-11-25): one row per trigger (campaign past 60%, or a new client).
-- state: planning → filters → tam (Check TAM, 2026-11-28) → sample → approval1 → approved (→ part 2/3) | rejected | stuck
CREATE TABLE IF NOT EXISTS campaign_plans (
  id             SERIAL PRIMARY KEY,
  trigger_key    TEXT NOT NULL UNIQUE,
  ws_rec         TEXT NOT NULL,
  client         TEXT NOT NULL DEFAULT '',
  state          TEXT NOT NULL,
  plan           JSONB,
  lead_list_rec  TEXT,
  campaign_rec   TEXT,
  decision_rec   TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Campaign creation part 2 (Scribe copy, approval 2, client portal), 2026-11-25.
ALTER TABLE campaign_plans ADD COLUMN IF NOT EXISTS decision2_rec TEXT;
ALTER TABLE campaign_plans ADD COLUMN IF NOT EXISTS copy JSONB;
ALTER TABLE campaign_plans ADD COLUMN IF NOT EXISTS copy_state TEXT;
ALTER TABLE campaign_plans ADD COLUMN IF NOT EXISTS copy_issues JSONB;
ALTER TABLE campaign_plans ADD COLUMN IF NOT EXISTS atlas_take TEXT; -- approval 2: why Atlas thinks it will work + the success he expects (Alex 2026-11-30)
ALTER TABLE campaign_plans ADD COLUMN IF NOT EXISTS copy_round INT NOT NULL DEFAULT 1;
ALTER TABLE campaign_plans ADD COLUMN IF NOT EXISTS copy_feedback TEXT;
ALTER TABLE campaign_plans ADD COLUMN IF NOT EXISTS plan_round INT NOT NULL DEFAULT 1;
ALTER TABLE campaign_plans ADD COLUMN IF NOT EXISTS plan_error TEXT;
ALTER TABLE campaign_plans ADD COLUMN IF NOT EXISTS launch_tries INT NOT NULL DEFAULT 0;
-- HQ round 6 (Alex, 2026-11-28): what Alex says the campaign should be about (the New campaign brief,
-- optional) and his "Request changes" notes on approval 1 (Atlas re-plans with them, one round each).
ALTER TABLE campaign_plans ADD COLUMN IF NOT EXISTS brief TEXT;
ALTER TABLE campaign_plans ADD COLUMN IF NOT EXISTS plan_feedback TEXT;
-- The SOP list ladder (Alex, 2026-11-28): goal type, current rung, every measured rung (yield), the end
-- reason and any shortfall flag (leadlist/ladder.ts LadderState). Null = a plan before approval 1.
ALTER TABLE campaign_plans ADD COLUMN IF NOT EXISTS ladder JSONB;
-- Who reviews after approval 2 (Alex, 2026-11-29; agents/freeCampaign.ts): Dulcy's own campaigns skip the client
-- review (review_note says so on the plan); Dulcy Free Campaigns go to the prospect by email: prospect = who it is
-- for ({name, email, company, source}; never in git), prospect_email = Atlas's draft ({to, subject, body, sheet,
-- round, status}), prospect_feedback = Alex's Request changes notes on that card. Nothing is sent by the engine.
ALTER TABLE campaign_plans ADD COLUMN IF NOT EXISTS review_note TEXT;
ALTER TABLE campaign_plans ADD COLUMN IF NOT EXISTS prospect JSONB;
ALTER TABLE campaign_plans ADD COLUMN IF NOT EXISTS prospect_email JSONB;
ALTER TABLE campaign_plans ADD COLUMN IF NOT EXISTS prospect_feedback TEXT;

-- ---------- Dulcy HQ (the private web app), 2026-11-25 ----------
-- Logins. Passwords are scrypt hashes (never stored or printed in clear). role: owner | member.
CREATE TABLE IF NOT EXISTS hq_users (
  id             SERIAL PRIMARY KEY,
  email          TEXT NOT NULL UNIQUE,      -- lower case
  name           TEXT NOT NULL DEFAULT '',  -- first name, written as Decided By
  password_hash  TEXT,                      -- NULL = Google sign-in only
  role           TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner','member')),
  disabled       BOOLEAN NOT NULL DEFAULT false,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Sessions: the cookie holds a random id (signed); only its sha256 is kept here, so a database
-- copy cannot be used to log in. Logging out deletes the row.
CREATE TABLE IF NOT EXISTS hq_sessions (
  id_hash     TEXT PRIMARY KEY,
  user_id     INT NOT NULL REFERENCES hq_users(id) ON DELETE CASCADE,
  expires_at  TIMESTAMPTZ NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen   TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- How the session was made (2026-11-28, MONEY_REQUIRES_GOOGLE): 'password' or 'google'. Sessions from before
-- this column count as password (fail closed: money needs a fresh Google sign-in once the flag is on).
ALTER TABLE hq_sessions ADD COLUMN IF NOT EXISTS login_method TEXT NOT NULL DEFAULT 'password';
ALTER TABLE hq_sessions DROP CONSTRAINT IF EXISTS hq_sessions_login_method_check;
ALTER TABLE hq_sessions ADD CONSTRAINT hq_sessions_login_method_check CHECK (login_method IN ('password','google'));
-- Login attempts, for the rate limit (failed tries per email and per address in 15 minutes).
CREATE TABLE IF NOT EXISTS hq_login_attempts (
  id          BIGSERIAL PRIMARY KEY,
  email       TEXT NOT NULL,
  ip          TEXT NOT NULL,
  ok          BOOLEAN NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hq_login_attempts_recent ON hq_login_attempts (created_at);

-- Every report an agent writes (brief, client health, call review, money report, ideas...).
-- Shown in HQ; posted to Slack only while SLACK_REPORTS=on (urgent alerts always post).
CREATE TABLE IF NOT EXISTS hq_reports (
  id          BIGSERIAL PRIMARY KEY,
  agent       TEXT NOT NULL,              -- Ada, Atlas, Cole, Ledger, Sienna, Riley...
  kind        TEXT NOT NULL,              -- brief | client_health | call_review | money_report | ...
  title       TEXT NOT NULL,
  summary     TEXT NOT NULL DEFAULT '',   -- 1-2 lines for the card
  body        TEXT NOT NULL DEFAULT '',   -- full text (markdown)
  link        TEXT,
  data        JSONB,                      -- structured extras (e.g. a call review's score and 3 fixes)
  urgent      BOOLEAN NOT NULL DEFAULT false,
  dry_run     BOOLEAN NOT NULL DEFAULT false,
  job_id      BIGINT,
  dedupe_key  TEXT UNIQUE,                -- the same report is saved once (job retries)
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hq_reports_agent ON hq_reports (agent, created_at DESC);

-- Chat with Ada and the agents. A thread is a person ↔ one agent, or Ada ↔ an agent (ask_agent).
CREATE TABLE IF NOT EXISTS hq_chat_threads (
  id             BIGSERIAL PRIMARY KEY,
  user_id        INT REFERENCES hq_users(id) ON DELETE SET NULL,
  agent          TEXT NOT NULL,
  asked_by       TEXT NOT NULL DEFAULT 'user',   -- 'user' or the asking agent ('Ada')
  parent_id      BIGINT REFERENCES hq_chat_threads(id) ON DELETE SET NULL,
  title          TEXT NOT NULL DEFAULT '',
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hq_chat_threads_agent ON hq_chat_threads (agent, updated_at DESC);
CREATE TABLE IF NOT EXISTS hq_chat_messages (
  id          BIGSERIAL PRIMARY KEY,
  thread_id   BIGINT NOT NULL REFERENCES hq_chat_threads(id) ON DELETE CASCADE,
  role        TEXT NOT NULL CHECK (role IN ('user','assistant')),
  author      TEXT NOT NULL,               -- 'Alex', 'Ada', 'Atlas'...
  text        TEXT NOT NULL,
  sources     JSONB NOT NULL DEFAULT '[]', -- what the answer was read from
  tools       JSONB NOT NULL DEFAULT '[]', -- tool calls made (name, input, short result)
  usage       JSONB,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hq_chat_messages_thread ON hq_chat_messages (thread_id, id);

-- HQ Chat files (Alex 2026-11-29): what Alex attaches to a message (direction 'in') and what an agent
-- sends back in its answer (direction 'out'). The bytes are on the server disk (HQ_CHAT_FILES_DIR,
-- a persistent volume) under storage_key; only the owner can open them. A file uploaded but never
-- sent (message_id NULL) is removed after a day.
CREATE TABLE IF NOT EXISTS hq_chat_files (
  id           BIGSERIAL PRIMARY KEY,
  thread_id    BIGINT REFERENCES hq_chat_threads(id) ON DELETE SET NULL,
  message_id   BIGINT REFERENCES hq_chat_messages(id) ON DELETE SET NULL,
  user_id      INTEGER,                    -- the HQ login that uploaded it, or whose chat the agent answered
  uploader     TEXT NOT NULL,              -- 'Alex' or the agent's name
  direction    TEXT NOT NULL CHECK (direction IN ('in','out')),
  name         TEXT NOT NULL,
  mime         TEXT NOT NULL,              -- from the content sniff, never from the browser
  kind         TEXT NOT NULL,              -- image / pdf / docx / xlsx / csv / txt / md
  size         INTEGER NOT NULL,
  sha256       TEXT NOT NULL,
  storage_key  TEXT NOT NULL UNIQUE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hq_chat_files_message ON hq_chat_files (message_id);
CREATE INDEX IF NOT EXISTS hq_chat_files_pending ON hq_chat_files (user_id, created_at) WHERE message_id IS NULL;

-- Each agent's own to-do list (the Airtable Tasks table has no Agent field; kept here instead).
CREATE TABLE IF NOT EXISTS hq_agent_tasks (
  id          BIGSERIAL PRIMARY KEY,
  agent       TEXT NOT NULL,
  title       TEXT NOT NULL,
  due_date    DATE,
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done')),
  client      TEXT NOT NULL DEFAULT '',
  link        TEXT,
  notes       TEXT NOT NULL DEFAULT '',
  source_key  TEXT UNIQUE,                 -- a generator makes one task per source (e.g. plan-next:<campaign>)
  done_note   TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  done_at     TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS hq_agent_tasks_open ON hq_agent_tasks (agent, status, due_date);
-- Agent task lists (Alex, 2026-11-25: "the task should be assigned to them, and we could see and
-- ask for progress"). Status: open (not started) | in_progress | waiting_alex | done. Each task has a
-- one-line progress note and the time it last changed (updated_at: only bumped when the title,
-- status, note, due date or link changes, so a task nobody touches goes stale). The engine opens,
-- updates and closes them with upsertAgentTask() (engine/src/hq/agentTasks.ts), one row per source_key.
-- job_kind/job_record/job_input: the engine job that moves it; Ada re-queues it when it stalls.
-- waiting_until: a planned wait (an account resting until its retest) is not "stalled" before then.
ALTER TABLE hq_agent_tasks DROP CONSTRAINT IF EXISTS hq_agent_tasks_status_check;
ALTER TABLE hq_agent_tasks ADD CONSTRAINT hq_agent_tasks_status_check CHECK (status IN ('open','in_progress','waiting_alex','done'));
ALTER TABLE hq_agent_tasks ADD COLUMN IF NOT EXISTS progress_note TEXT NOT NULL DEFAULT '';
ALTER TABLE hq_agent_tasks ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;
UPDATE hq_agent_tasks SET updated_at = COALESCE(done_at, created_at) WHERE updated_at IS NULL;
ALTER TABLE hq_agent_tasks ALTER COLUMN updated_at SET DEFAULT now();
ALTER TABLE hq_agent_tasks ALTER COLUMN updated_at SET NOT NULL;
ALTER TABLE hq_agent_tasks ADD COLUMN IF NOT EXISTS priority TEXT NOT NULL DEFAULT 'normal';
ALTER TABLE hq_agent_tasks ADD COLUMN IF NOT EXISTS job_kind TEXT;
ALTER TABLE hq_agent_tasks ADD COLUMN IF NOT EXISTS job_record TEXT;
ALTER TABLE hq_agent_tasks ADD COLUMN IF NOT EXISTS job_input JSONB;
ALTER TABLE hq_agent_tasks ADD COLUMN IF NOT EXISTS waiting_until TIMESTAMPTZ;
ALTER TABLE hq_agent_tasks ADD COLUMN IF NOT EXISTS requeues INT NOT NULL DEFAULT 0;
ALTER TABLE hq_agent_tasks ADD COLUMN IF NOT EXISTS requeued_at TIMESTAMPTZ;
ALTER TABLE hq_agent_tasks ADD COLUMN IF NOT EXISTS decision_rec TEXT;          -- the Airtable Decision a waiting_alex task waits on
CREATE INDEX IF NOT EXISTS hq_agent_tasks_done ON hq_agent_tasks (done_at DESC) WHERE status = 'done';
-- Task progress and estimates (Alex 2026-11-29: "estimated completion time and a progress bar that fills
-- as it progresses for all agents"). The bar fills only from real data (CLAUDE.md: no invented
-- percentages): progress_step of progress_total (+ a short label) when the agent knows its steps,
-- otherwise the status stage. started_at = when this round of work began (created, or reopened after
-- done): the estimate is the agent's own median of done_at - started_at for the same kind of task.
ALTER TABLE hq_agent_tasks ADD COLUMN IF NOT EXISTS progress_step INT;
ALTER TABLE hq_agent_tasks ADD COLUMN IF NOT EXISTS progress_total INT;
ALTER TABLE hq_agent_tasks ADD COLUMN IF NOT EXISTS progress_label TEXT;
ALTER TABLE hq_agent_tasks ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ;
UPDATE hq_agent_tasks SET started_at = created_at WHERE started_at IS NULL;
ALTER TABLE hq_agent_tasks ALTER COLUMN started_at SET DEFAULT now();
ALTER TABLE hq_agent_tasks ALTER COLUMN started_at SET NOT NULL;
ALTER TABLE hq_agent_tasks DROP CONSTRAINT IF EXISTS hq_agent_tasks_progress_check;
ALTER TABLE hq_agent_tasks ADD CONSTRAINT hq_agent_tasks_progress_check CHECK (
  (progress_step IS NULL AND progress_total IS NULL) OR (progress_total BETWEEN 1 AND 50 AND progress_step BETWEEN 0 AND progress_total));
CREATE INDEX IF NOT EXISTS hq_agent_tasks_eta ON hq_agent_tasks (agent, done_at) WHERE status = 'done';
-- Every visible change to a task tells the open HQ pages (the server LISTENs on hq_agent_tasks; the
-- payload is only the agent's name). Covers the engine, HQ buttons and the agent-task CLI alike.
CREATE OR REPLACE FUNCTION hq_agent_tasks_notify() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN PERFORM pg_notify('hq_agent_tasks', NEW.agent); RETURN NULL; END $$;
DROP TRIGGER IF EXISTS hq_agent_tasks_notify_ins ON hq_agent_tasks;
CREATE TRIGGER hq_agent_tasks_notify_ins AFTER INSERT ON hq_agent_tasks FOR EACH ROW EXECUTE FUNCTION hq_agent_tasks_notify();
DROP TRIGGER IF EXISTS hq_agent_tasks_notify_upd ON hq_agent_tasks;
CREATE TRIGGER hq_agent_tasks_notify_upd AFTER UPDATE ON hq_agent_tasks FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.updated_at IS DISTINCT FROM NEW.updated_at
     OR OLD.progress_step IS DISTINCT FROM NEW.progress_step OR OLD.progress_total IS DISTINCT FROM NEW.progress_total
     OR OLD.progress_label IS DISTINCT FROM NEW.progress_label)
  EXECUTE FUNCTION hq_agent_tasks_notify();
-- Signed task-update links (POST /agent-task/<id>) used by agent routines: one row per accepted update,
-- for the 30-per-task-per-hour limit. Rows older than a day are dropped.
CREATE TABLE IF NOT EXISTS hq_agent_task_link_updates (
  task_id BIGINT NOT NULL,
  at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hq_agent_task_link_updates_task ON hq_agent_task_link_updates (task_id, at);

-- HQ sign-up and user management (2026-11-25). A sign-up is a row with pending=true AND
-- disabled=true: every login path refuses disabled and pending users, so a request can never get
-- a session. The owner approves (role), denies (row deleted), disables, re-enables, resets.
ALTER TABLE hq_users ADD COLUMN IF NOT EXISTS pending BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE hq_users ADD COLUMN IF NOT EXISTS requested_at TIMESTAMPTZ;
ALTER TABLE hq_users ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ;
-- kind: login | signup (sign-ups have their own rate limit, per email and per address).
ALTER TABLE hq_login_attempts ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'login';
-- Every user-management action: who did what to whom, when.
CREATE TABLE IF NOT EXISTS hq_user_events (
  id          BIGSERIAL PRIMARY KEY,
  actor       TEXT NOT NULL,              -- the owner's email, or the email that signed up
  action      TEXT NOT NULL,              -- signup | approve | deny | role | disable | enable | password | add
  target      TEXT NOT NULL,              -- the user's email
  detail      TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hq_user_events_recent ON hq_user_events (created_at DESC);

-- "Done?" questions answered "not yet": not asked again for that task until quiet_until.
CREATE TABLE IF NOT EXISTS hq_task_checks (
  task_id     TEXT PRIMARY KEY,
  quiet_until TIMESTAMPTZ NOT NULL
);

-- "Needs you" (2026-11-25): things an agent or a Claude session asks Alex (or a member) to do,
-- e.g. "Atlas: reply to Pete about Twenty West", "Setup: publish the Google calendar app".
-- Added with addAsk() (engine/src/hq/asks.ts) or the CLI `ask add`; one row per dedupe_key.
-- Gone from HQ once done_at is set; hidden until snoozed_until. audience 'owner' = only owners
-- see it; 'everyone' = members too (never for Ledger or Sienna: money and content are owner-only).
CREATE TABLE IF NOT EXISTS hq_asks (
  id            BIGSERIAL PRIMARY KEY,
  agent         TEXT NOT NULL,
  title         TEXT NOT NULL,
  why           TEXT NOT NULL DEFAULT '',
  steps         TEXT NOT NULL DEFAULT '',
  action_label  TEXT NOT NULL DEFAULT '',
  action_url    TEXT NOT NULL DEFAULT '',     -- a relative HQ route (decisions/Replies) or an https:// link
  priority      TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('high','normal')),
  audience      TEXT NOT NULL DEFAULT 'owner' CHECK (audience IN ('owner','everyone')),
  dedupe_key    TEXT NOT NULL UNIQUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  done_at       TIMESTAMPTZ,
  done_by       TEXT,
  snoozed_until TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS hq_asks_open ON hq_asks (created_at DESC) WHERE done_at IS NULL;
-- Needs you day switcher (2026-11-25): an ask can be due on a day (shown on that day, "Tomorrow"
-- the day before), and flagged money or client-facing (those come first on Today).
ALTER TABLE hq_asks ADD COLUMN IF NOT EXISTS due_date DATE;
ALTER TABLE hq_asks ADD COLUMN IF NOT EXISTS client_facing BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE hq_asks ADD COLUMN IF NOT EXISTS money BOOLEAN NOT NULL DEFAULT false;

-- "Not now" on a Needs-you item that lives elsewhere (a Riley System Issue): hidden until quiet_until.
CREATE TABLE IF NOT EXISTS hq_needs_quiet (
  item_key    TEXT PRIMARY KEY,               -- e.g. issue:rec...
  quiet_until TIMESTAMPTZ NOT NULL,
  set_by      TEXT NOT NULL DEFAULT ''
);

-- HQ Inbox → AI replier (2026-11-25): every save of a client's Reply Agent settings row from HQ
-- (who, when, which fields from what to what) and every "Get calendar link" request.
CREATE TABLE IF NOT EXISTS hq_settings_log (
  id          BIGSERIAL PRIMARY KEY,
  actor       TEXT NOT NULL,
  action      TEXT NOT NULL,                  -- 'save' | 'calendar_invite'
  ws_rec      TEXT NOT NULL DEFAULT '',
  row_id      TEXT NOT NULL DEFAULT '',
  changes     JSONB NOT NULL DEFAULT '[]',    -- [{field, from, to}] (save) or {provider, email, expiresAt} (invite)
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hq_settings_log_ws ON hq_settings_log (ws_rec, created_at DESC);

-- Sean was renamed Echo (Alex, 2026-11-25): carry HQ's own rows over. Idempotent; matches nothing after the first boot.
UPDATE hq_reports SET agent = 'Echo' WHERE agent = 'Sean';
UPDATE hq_chat_threads SET agent = 'Echo' WHERE agent = 'Sean';
UPDATE hq_agent_tasks SET agent = 'Echo' WHERE agent = 'Sean';
UPDATE hq_asks SET agent = 'Echo' WHERE agent = 'Sean';

-- HQ client portal (2026-11-26): role 'client' = one client's own login. It sees only that client's
-- results (/hq/api/portal/*); every other HQ route refuses it. client_rec is the client's main
-- Workspace IDs record (workspaces that are one client, like Twenty West + "(Internal)", count as
-- one: the server finds the group from any of its records). Only the owner makes one (Users page);
-- a sign-up is always a pending member, and no owner/member row can become a client.
ALTER TABLE hq_users ADD COLUMN IF NOT EXISTS client_rec TEXT;
ALTER TABLE hq_users ADD COLUMN IF NOT EXISTS client_name TEXT NOT NULL DEFAULT '';
ALTER TABLE hq_users DROP CONSTRAINT IF EXISTS hq_users_role_check;
ALTER TABLE hq_users ADD CONSTRAINT hq_users_role_check CHECK (role IN ('owner','member','client'));
ALTER TABLE hq_users DROP CONSTRAINT IF EXISTS hq_users_client_link;
ALTER TABLE hq_users ADD CONSTRAINT hq_users_client_link CHECK (
  (role = 'client') = (client_rec IS NOT NULL AND client_rec ~ '^rec[A-Za-z0-9]{14}$') AND NOT (role = 'client' AND pending));

-- HQ Content (2026-11-26): every idea decision HQ writes to the Content Channels table (who, when,
-- which record, which fields from what to what). The same fields the Content Center's buttons write.
CREATE TABLE IF NOT EXISTS hq_content_log (
  id          BIGSERIAL PRIMARY KEY,
  actor       TEXT NOT NULL,
  action      TEXT NOT NULL,                  -- 'idea_approve' | 'idea_reject'
  record_id   TEXT NOT NULL,
  title       TEXT NOT NULL DEFAULT '',
  changes     JSONB NOT NULL DEFAULT '[]',    -- [{field, from, to}]
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hq_content_log_at ON hq_content_log (created_at DESC);

-- HQ client portal v2 (2026-11-26): portal.dulcy.io replaces Softr.
-- A sign-up on the portal host is a pending request (portal_signup) the owner links to a client; it
-- never becomes a client by itself (only a Google-verified email matching Airtable Portal Users can).
ALTER TABLE hq_users ADD COLUMN IF NOT EXISTS portal_signup BOOLEAN NOT NULL DEFAULT false;
-- One-time set-password links (setup for existing Softr users, and password resets). Only the
-- token's sha256 is kept; a link works once and expires.
CREATE TABLE IF NOT EXISTS hq_portal_tokens (
  id_hash     TEXT PRIMARY KEY,
  user_id     INT NOT NULL REFERENCES hq_users(id) ON DELETE CASCADE,
  purpose     TEXT NOT NULL,                    -- 'setup' | 'reset'
  created_by  TEXT NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- "Forgot password" asks from the portal: the owner sees them on Users and makes a link.
CREATE TABLE IF NOT EXISTS hq_portal_resets (
  id          BIGSERIAL PRIMARY KEY,
  user_id     INT NOT NULL REFERENCES hq_users(id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  handled_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS hq_portal_resets_open ON hq_portal_resets (user_id) WHERE handled_at IS NULL;
-- Every write a client makes from the portal: who, when, what (table, record, field names; no values).
CREATE TABLE IF NOT EXISTS hq_portal_writes (
  id          BIGSERIAL PRIMARY KEY,
  user_id     INT REFERENCES hq_users(id) ON DELETE SET NULL,
  user_email  TEXT NOT NULL,
  client_rec  TEXT NOT NULL,
  action      TEXT NOT NULL,
  table_id    TEXT NOT NULL,
  record_id   TEXT NOT NULL,
  fields      TEXT[] NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hq_portal_writes_at ON hq_portal_writes (created_at DESC);
-- Campaign reviews sent from the portal (2026-12-07): the same answer (client, campaign, decision and the
-- same notes) sent again within 10 minutes returns the first Campaign Feedback record instead of making a
-- second one (MJJ Brilliant approved the same campaign twice ~30 s apart). A different decision or new notes
-- still makes a new record. Keeps a fingerprint (sha256 of the fields), never the notes themselves.
CREATE TABLE IF NOT EXISTS hq_portal_reviews (
  id           BIGSERIAL PRIMARY KEY,
  client_rec   TEXT NOT NULL,
  campaign_rec TEXT NOT NULL,
  decision     TEXT NOT NULL,
  fingerprint  TEXT NOT NULL,
  record_id    TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hq_portal_reviews_recent ON hq_portal_reviews (client_rec, campaign_rec, created_at DESC);
-- Campaign reviews sent from the portal (2026-12-07): the same answer (client, campaign, decision and the
-- same notes) sent again within 10 minutes returns the first Campaign Feedback record instead of making a
-- second one (MJJ Brilliant approved the same campaign twice ~30 s apart). A different decision or new notes
-- still makes a new record. Holds a fingerprint (sha256 of the fields), never the notes themselves.
CREATE TABLE IF NOT EXISTS hq_portal_reviews (
  id           BIGSERIAL PRIMARY KEY,
  client_rec   TEXT NOT NULL,
  campaign_rec TEXT NOT NULL,
  decision     TEXT NOT NULL,
  fingerprint  TEXT NOT NULL,
  record_id    TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hq_portal_reviews_recent ON hq_portal_reviews (client_rec, campaign_rec, created_at DESC);
-- Portal email codes (2026-11-30): a portal sign-up proves its email with a 6-digit code (sent through
-- Close from Dulcy's mailbox) before it can link itself; "Forgot password" uses a code too. Only the
-- code's sha256 is kept; 10 minutes, 5 tries, a new code ends the older one.
ALTER TABLE hq_users ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS hq_portal_codes (
  id          BIGSERIAL PRIMARY KEY,
  user_id     INT NOT NULL REFERENCES hq_users(id) ON DELETE CASCADE,
  purpose     TEXT NOT NULL,                    -- 'verify' | 'reset'
  code_hash   TEXT NOT NULL,
  sent        BOOLEAN NOT NULL DEFAULT false,
  tries       INT NOT NULL DEFAULT 0,
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hq_portal_codes_user ON hq_portal_codes (user_id, purpose, created_at DESC);
-- Who opened Access & logins (credentials), and when: one row per view (no values).
CREATE TABLE IF NOT EXISTS hq_portal_views (
  id          BIGSERIAL PRIMARY KEY,
  user_id     INT REFERENCES hq_users(id) ON DELETE SET NULL,
  user_email  TEXT NOT NULL,
  client_rec  TEXT NOT NULL,
  what        TEXT NOT NULL,
  ip          TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hq_portal_views_at ON hq_portal_views (created_at DESC);
-- Documents a client uploads from the portal (2026-11-30): kept per client (main Workspace IDs record),
-- bytes on the HQ server (HQ_CHAT_FILES_DIR/client-docs), never deleted by HQ. pub_key = the portal's handle.
CREATE TABLE IF NOT EXISTS hq_client_docs (
  id           BIGSERIAL PRIMARY KEY,
  client_rec   TEXT NOT NULL,
  user_id      INT REFERENCES hq_users(id) ON DELETE SET NULL,
  uploader     TEXT NOT NULL,
  name         TEXT NOT NULL,
  mime         TEXT NOT NULL,                 -- from the content sniff, never from the browser
  kind         TEXT NOT NULL,
  size         INTEGER NOT NULL,
  sha256       TEXT NOT NULL,
  storage_key  TEXT NOT NULL UNIQUE,
  pub_key      TEXT NOT NULL UNIQUE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hq_client_docs_client ON hq_client_docs (client_rec, id DESC);

-- Batch 4b (2026-11-27): chat like Slack. Several chats per agent; HQ opens the one you had open
-- last (opened_at); old chats can be archived (hidden, restorable). Additive and idempotent: every
-- chat saved before this keeps its messages and becomes a chat in the list, and the last one used
-- per agent is the one that opens (opened_at starts as its last message time).
ALTER TABLE hq_chat_threads ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
ALTER TABLE hq_chat_threads ADD COLUMN IF NOT EXISTS opened_at TIMESTAMPTZ;
UPDATE hq_chat_threads SET opened_at = updated_at WHERE opened_at IS NULL;
ALTER TABLE hq_chat_threads ALTER COLUMN opened_at SET DEFAULT now();
CREATE INDEX IF NOT EXISTS hq_chat_threads_open ON hq_chat_threads (user_id, agent, opened_at DESC) WHERE archived_at IS NULL;

-- Riley n8n fixes (Alex 2026-11-27): the full workflow as it was before the engine changed it on
-- Alex's ✅, so `riley-n8n-rollback <issueId>` can put it back. Never printed (it can hold old
-- hardcoded keys); the System Issue's Rollback field only gets a short pointer to the row.
CREATE TABLE IF NOT EXISTS riley_n8n_rollbacks (
  id             BIGSERIAL PRIMARY KEY,
  issue_id       TEXT NOT NULL,
  workflow_id    TEXT NOT NULL,
  workflow_name  TEXT NOT NULL DEFAULT '',
  job_id         BIGINT,
  previous       JSONB NOT NULL,
  patch          JSONB NOT NULL,
  was_active     BOOLEAN NOT NULL DEFAULT false,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  applied_at     TIMESTAMPTZ,
  rolled_back_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS riley_n8n_rollbacks_issue ON riley_n8n_rollbacks (issue_id, id DESC);
-- Riley: Make (make.com) changes through Alex's card (Alex 2026-12-11). Before an engine save the full previous
-- blueprint and the on/off state are kept here, so riley-make-rollback <id> can put the scenario back.
CREATE TABLE IF NOT EXISTS riley_make_rollbacks (
  id             BIGSERIAL PRIMARY KEY,
  decision_id    TEXT NOT NULL,
  scenario_id    TEXT NOT NULL,
  scenario_name  TEXT NOT NULL DEFAULT '',
  job_id         BIGINT,
  op             TEXT NOT NULL,
  previous       JSONB NOT NULL,
  change         JSONB NOT NULL,
  was_active     BOOLEAN NOT NULL DEFAULT false,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  applied_at     TIMESTAMPTZ,
  rolled_back_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS riley_make_rollbacks_scenario ON riley_make_rollbacks (scenario_id, id DESC);
-- Riley: switch off old n8n workflows the engine replaces (Alex 2026-11-29: the Apify scrapers off for now; the
-- duplicates in automations/n8n-map-2026-11-29.md). One card per list, ever (riley_n8n_off_cards). On Alex's ✅ each
-- workflow is DEACTIVATED (never deleted), one by one, and the outcome is kept here (was it on before, why it failed).
CREATE TABLE IF NOT EXISTS riley_n8n_off_cards (
  list         TEXT PRIMARY KEY,
  decision_id  TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS riley_n8n_off (
  id           BIGSERIAL PRIMARY KEY,
  list         TEXT NOT NULL,
  workflow_id  TEXT NOT NULL,
  name         TEXT NOT NULL DEFAULT '',
  result       TEXT NOT NULL,              -- off | already_off | failed | would_switch_off
  was_active   BOOLEAN,
  why          TEXT NOT NULL DEFAULT '',
  job_id       BIGINT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- HQ phone notifications (Web Push), Alex 2026-11-27. Additive and idempotent.
-- The VAPID key pair (made on first start when VAPID_* env is not set). The private key never leaves the server.
CREATE TABLE IF NOT EXISTS hq_push_keys (
  id           INT PRIMARY KEY CHECK (id = 1),
  public_key   TEXT NOT NULL,
  private_key  TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- One row per device (browser push subscription) of an HQ login. 404/410 from the push service = removed.
CREATE TABLE IF NOT EXISTS hq_push_subscriptions (
  id           BIGSERIAL PRIMARY KEY,
  user_id      INT NOT NULL REFERENCES hq_users(id) ON DELETE CASCADE,
  endpoint     TEXT NOT NULL UNIQUE,
  p256dh       TEXT NOT NULL,
  auth         TEXT NOT NULL,
  user_agent   TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_ok_at   TIMESTAMPTZ,
  failures     INT NOT NULL DEFAULT 0,
  last_error   TEXT
);
CREATE INDEX IF NOT EXISTS hq_push_subscriptions_user ON hq_push_subscriptions (user_id);
-- Per person: which kinds are on (default all; on_step is added further down), and the send limits' state
-- (last push, last decision push for grouping, pushes today in New York).
CREATE TABLE IF NOT EXISTS hq_push_settings (
  user_id                INT PRIMARY KEY REFERENCES hq_users(id) ON DELETE CASCADE,
  on_decision            BOOLEAN NOT NULL DEFAULT true,
  on_agent               BOOLEAN NOT NULL DEFAULT true,
  on_urgent              BOOLEAN NOT NULL DEFAULT true,
  on_good                BOOLEAN NOT NULL DEFAULT true,
  last_push_at           TIMESTAMPTZ,
  last_decision_push_at  TIMESTAMPTZ,
  day                    TEXT NOT NULL DEFAULT '',
  day_count              INT NOT NULL DEFAULT 0,
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Every push per person: one row per (person, dedupe key), so the same event is never pushed twice.
-- status: pending (waiting for the minute / grouping window) | sent | capped (daily cap) | expired (30 min old).
CREATE TABLE IF NOT EXISTS hq_push_log (
  id           BIGSERIAL PRIMARY KEY,
  user_id      INT NOT NULL REFERENCES hq_users(id) ON DELETE CASCADE,
  type         TEXT NOT NULL,                 -- decision | agent | urgent | good | test
  dedupe_key   TEXT NOT NULL,
  title        TEXT NOT NULL DEFAULT '',
  body         TEXT NOT NULL DEFAULT '',
  url          TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','capped','expired')),
  batch        TEXT,                          -- rows sent as one push share a batch
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at      TIMESTAMPTZ,
  UNIQUE (user_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS hq_push_log_pending ON hq_push_log (user_id, created_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS hq_push_log_at ON hq_push_log (created_at);
-- The watch loop: when each detector last ran, and baseline_at (its first run only records what is
-- already there: nothing that existed before is pushed). hq_push_seen: what was seen (new = not seen before).
CREATE TABLE IF NOT EXISTS hq_push_watch (
  name         TEXT PRIMARY KEY,
  baseline_at  TIMESTAMPTZ,
  last_run_at  TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS hq_push_seen (
  key          TEXT PRIMARY KEY,              -- <namespace>:<id>, e.g. decision:rec…
  seen_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hq_push_seen_at ON hq_push_seen (seen_at);
-- Which screen each person had open (unused since 2026-11-28: chat presence is kept in memory, hq/presence.ts).
CREATE TABLE IF NOT EXISTS hq_push_presence (
  user_id      INT PRIMARY KEY REFERENCES hq_users(id) ON DELETE CASCADE,
  route        TEXT NOT NULL DEFAULT '',
  visible      BOOLEAN NOT NULL DEFAULT false,
  seen_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Step-by-step updates (Alex 2026-11-28): a push when a Lead List or Campaign Center step finishes
-- (owner only, on by default). The index keeps the watch loop's "jobs finished lately" reads cheap.
ALTER TABLE hq_push_settings ADD COLUMN IF NOT EXISTS on_step BOOLEAN NOT NULL DEFAULT true;
CREATE INDEX IF NOT EXISTS jobs_status_updated ON jobs (status, updated_at);

-- Finances → Personal (Alex 2026-11-28): Alex's own cards and bank accounts linked through Plaid,
-- read only. access_token_enc is the Plaid access token sealed with AES-256-GCM (key derived from
-- ENGINE_SECRET, bound to item_id); the clear token is never stored, logged or sent to a browser.
CREATE TABLE IF NOT EXISTS hq_plaid_items (
  id                SERIAL PRIMARY KEY,
  item_id           TEXT NOT NULL UNIQUE,
  institution       TEXT NOT NULL DEFAULT '',
  access_token_enc  TEXT NOT NULL,
  added_by          TEXT NOT NULL DEFAULT '',
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Finances, every month (HQ round 9, Alex 2026-11-29): the monthly costs split (client operations,
-- business operations, personal) and the counted lines, one row per New York month ('YYYY-MM'). This
-- month's row is replaced on each owner read; past months stay as they were. Owner only (money).
CREATE TABLE IF NOT EXISTS hq_finance_months (
  month       TEXT PRIMARY KEY,
  client      NUMERIC,
  business    NUMERIC,
  personal    NUMERIC,
  lines       JSONB NOT NULL DEFAULT '[]',
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- HQ Content round 5 (Alex 2026-11-28): "complete distribution stats" inside HQ. Per video and per
-- platform slot (a Content Distribution record id, or 'TikTok', which has no draft row in the
-- Content OS): where and when it was posted, and its views, likes and comments, typed in by Alex.
-- Airtable has no stats fields; the post URL also goes to the draft's Published URL (as the Content
-- Center's "mark as published" writes it). Nothing here posts or schedules.
CREATE TABLE IF NOT EXISTS hq_content_posts (
  id          BIGSERIAL PRIMARY KEY,
  content_id  TEXT NOT NULL,                  -- Content Channels record id
  slot        TEXT NOT NULL,                  -- Content Distribution record id, or 'TikTok'
  platform    TEXT NOT NULL,
  post_url    TEXT NOT NULL DEFAULT '',
  posted_on   DATE,
  views       INT,
  likes       INT,
  comments    INT,
  updated_by  TEXT NOT NULL DEFAULT '',
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (content_id, slot)
);

-- HQ voice (Alex 2026-11-28): one row per voice turn (speech to text) or read-aloud (text to speech),
-- for the hourly limit and the cost. Counts only: the clip and the words are never stored here.
CREATE TABLE IF NOT EXISTS hq_voice_uses (
  id          BIGSERIAL PRIMARY KEY,
  user_id     INT NOT NULL REFERENCES hq_users(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL,                   -- 'turn' | 'speak'
  seconds     NUMERIC,                         -- clip length (turn)
  chars       INT,                             -- characters read out (speak)
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hq_voice_uses_recent ON hq_voice_uses (user_id, kind, created_at DESC);

-- HQ voice call greetings (Alex 2026-11-29: "good morning, Alexander, what can I do to help", never the
-- same every time). One row per greeted call: the agent never says one of its last 3 to that person
-- again, and a call (call_id, made by the browser per call) is greeted once, also after a reconnect.
CREATE TABLE IF NOT EXISTS hq_voice_greetings (
  id          BIGSERIAL PRIMARY KEY,
  user_id     INT NOT NULL REFERENCES hq_users(id) ON DELETE CASCADE,
  agent       TEXT NOT NULL,
  call_id     TEXT NOT NULL,
  thread_id   BIGINT REFERENCES hq_chat_threads(id) ON DELETE SET NULL,
  text        TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, call_id)
);
CREATE INDEX IF NOT EXISTS hq_voice_greetings_recent ON hq_voice_greetings (user_id, agent, id DESC);

-- HQ Decisions "Request changes" (Alex, 2026-11-28, round 6). The Airtable Decisions table has no
-- notes/feedback field, so Alex's text lives here, keyed by the Decision record, and shows on the card.
-- routed = where it went ('plan' Atlas re-plans, 'copy' Scribe rewrites, 'task' the agent's HQ list).
CREATE TABLE IF NOT EXISTS hq_decision_feedback (
  id            BIGSERIAL PRIMARY KEY,
  decision_rec  TEXT NOT NULL,
  agent         TEXT NOT NULL DEFAULT '',
  text          TEXT NOT NULL,
  by_name       TEXT NOT NULL DEFAULT '',
  routed        TEXT NOT NULL DEFAULT '',
  note          TEXT NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hq_decision_feedback_rec ON hq_decision_feedback (decision_rec, created_at);

-- Talk about a card in chat (Alex, 2026-11-30): which owner chats are linked to which Decision card, and the one
-- short "Agreed:" line per card (newest wins, every line kept). On approve the newest line is the instruction the
-- working agent gets (hq/cardChat.ts). Chat agents write only these two tables; no card status changes from chat.
CREATE TABLE IF NOT EXISTS hq_card_links (
  id            BIGSERIAL PRIMARY KEY,
  decision_rec  TEXT NOT NULL,
  thread_id     BIGINT NOT NULL REFERENCES hq_chat_threads(id) ON DELETE CASCADE,
  agent         TEXT NOT NULL,
  linked_by     TEXT NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (decision_rec, thread_id)
);
CREATE INDEX IF NOT EXISTS hq_card_links_thread ON hq_card_links (thread_id);
CREATE TABLE IF NOT EXISTS hq_card_agreed (
  id            BIGSERIAL PRIMARY KEY,
  decision_rec  TEXT NOT NULL,
  thread_id     BIGINT REFERENCES hq_chat_threads(id) ON DELETE SET NULL,
  agent         TEXT NOT NULL,
  text          TEXT NOT NULL,
  by_name       TEXT NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hq_card_agreed_rec ON hq_card_agreed (decision_rec, id DESC);
-- Approval 1 with an Agreed line: Scribe's brief carries it (agents/scribe.ts).
ALTER TABLE campaign_plans ADD COLUMN IF NOT EXISTS chat_agreed TEXT;

-- Agents start instantly (Alex 2026-11-28: "like an instant webhook, not a schedule"). The engine
-- starts an agent's Claude Code routine through its API trigger when the agent has work. One row per
-- reason waiting to be sent (reasons within 2 minutes go out as ONE start), one row per start (what
-- was sent, when, the session link), and per agent the last start and any 429 wait. The routine
-- token is never stored here (it lives only in the server's .env).
CREATE TABLE IF NOT EXISTS agent_fire_pending (
  id          BIGSERIAL PRIMARY KEY,
  agent       TEXT NOT NULL,                   -- 'Riley', 'Sienna', ...
  reason      TEXT NOT NULL,                   -- one line: what happened
  details     TEXT NOT NULL DEFAULT '',        -- what the routine should do with it
  fire_id     BIGINT,                          -- the start it went out with (NULL = still waiting)
  dedupe_key  TEXT,                            -- one event = one reason (e.g. 'decision:rec…' from HQ and Slack)
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agent_fire_pending_open ON agent_fire_pending (agent, id) WHERE fire_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS agent_fire_pending_key ON agent_fire_pending (agent, dedupe_key) WHERE dedupe_key IS NOT NULL;
-- The HQ task a reason is about ("… (HQ task #12)"): the start carries that task's signed update link, and a
-- task still "Not started" 30 minutes after its start went out is re-sent once (resent_at marks the original).
ALTER TABLE agent_fire_pending ADD COLUMN IF NOT EXISTS task_id BIGINT;
ALTER TABLE agent_fire_pending ADD COLUMN IF NOT EXISTS resent_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS agent_fires (
  id           BIGSERIAL PRIMARY KEY,
  agent        TEXT NOT NULL,
  status       TEXT NOT NULL,                  -- sending | started | uncertain | waiting | failed
  reasons      JSONB NOT NULL DEFAULT '[]',
  session_id   TEXT NOT NULL DEFAULT '',
  session_url  TEXT NOT NULL DEFAULT '',
  http_status  INT,
  attempts     INT NOT NULL DEFAULT 0,
  error        TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS agent_fires_recent ON agent_fires (agent, created_at DESC);

CREATE TABLE IF NOT EXISTS agent_fire_state (
  agent           TEXT PRIMARY KEY,
  last_fire_at    TIMESTAMPTZ,                 -- last start that may have made a session
  blocked_until   TIMESTAMPTZ,                 -- 429 Retry-After, or a pause after 5xx
  in_flight_until TIMESTAMPTZ                  -- a start is being sent right now (lease)
);

-- Instant webhooks (Alex 2026-11-28: agents start on events, never on a timer).
-- One row per accepted POST /hooks/<source>: what came in and which jobs it started. A provider's own event id
-- (Slack event_id, Fathom webhook-id, Close event id) is kept once, so a retried delivery starts nothing twice.
-- info holds a short summary only (a Make/n8n error: scenario + message), never lead rows or email bodies.
CREATE TABLE IF NOT EXISTS hook_events (
  id          BIGSERIAL PRIMARY KEY,
  source      TEXT NOT NULL,
  event       TEXT NOT NULL,
  event_id    TEXT,
  jobs        TEXT[] NOT NULL DEFAULT '{}',
  info        JSONB NOT NULL DEFAULT '{}',
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS hook_events_once ON hook_events (source, event_id) WHERE event_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS hook_events_recent ON hook_events (source, received_at DESC);
-- An event that arrives while its job is already running: run it once more right after (the running job may
-- have read its data before the event). One row per job and record, however many events came in.
CREATE TABLE IF NOT EXISTS job_reruns (
  kind        TEXT NOT NULL,
  record_id   TEXT NOT NULL,
  input       JSONB NOT NULL DEFAULT '{}',
  reason      TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, record_id)
);

-- Hook secrets (Alex 2026-11-28: "all the tools should be connected to the agents", one command instead of manual setup).
-- One row per webhook source. The engine makes its own shared secrets (EmailBison, n8n, Make, Airtable) the first time
-- `hooks connect` needs them; the provider-issued ones (Close signature key, Fathom whsec_, Slack signing secret) are
-- stored by `hooks connect` (Close) or `hooks secret <source>` (hidden input). HOOK_SECRET_<SOURCE> in .env still wins.
-- sealed = AES-256-GCM with a key derived from ENGINE_SECRET (the source name as associated data); never returned,
-- logged or shown. state: pending = the secret exists, the provider is not wired yet (events are accepted, the job keeps
-- its old timer); connected = the provider sends events (the old timer is off, the backup sweep runs instead).
-- meta: non-secret facts only (EmailBison workspaces done, the n8n credential / error workflow ids, Decision cards).
CREATE TABLE IF NOT EXISTS hook_secrets (
  source        TEXT PRIMARY KEY,
  sealed        TEXT NOT NULL,
  origin        TEXT NOT NULL CHECK (origin IN ('engine', 'provider')),
  state         TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'connected')),
  meta          JSONB NOT NULL DEFAULT '{}',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  connected_at  TIMESTAMPTZ
);

-- Agent hand-offs (Round 6, Alex 2026-11-28: "Agent conversations is empty"). One row each time one agent
-- passes work to another: a failed job goes to Riley, Atlas's campaign plan starts Scribe's copy or a
-- Scout list step, Riley re-runs another agent's job. Written by recordHandoff() (hq/agentTalk.ts);
-- read by HQ Team → Agent conversations. dedupe_key keeps one row per hand-off however often it is seen.
CREATE TABLE IF NOT EXISTS hq_agent_handoffs (
  id          BIGSERIAL PRIMARY KEY,
  from_agent  TEXT NOT NULL,
  to_agent    TEXT NOT NULL,
  title       TEXT NOT NULL,
  detail      TEXT NOT NULL DEFAULT '',
  job_kind    TEXT,
  job_id      BIGINT,
  dry_run     BOOLEAN NOT NULL DEFAULT false,
  dedupe_key  TEXT UNIQUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hq_agent_handoffs_recent ON hq_agent_handoffs (created_at DESC);

-- inbox.reconcile (Alex 2026-11-28: "we don't lose any conversations"). One row per conversation (EmailBison
-- workspace + lead + campaign) the reply check found missing, behind, unmatched or skipped, and what it did.
-- Prospect data kept to what HQ shows: name, a masked email, company. Never in git.
-- status: would_create / would_update (dry run), writing (claimed), created, updated, unmatched, resolved, skipped, failed.
CREATE TABLE IF NOT EXISTS inbox_reconcile_items (
  id            BIGSERIAL PRIMARY KEY,
  conv_key      TEXT NOT NULL UNIQUE,
  team_id       INTEGER NOT NULL,
  reply_id      BIGINT NOT NULL,
  status        TEXT NOT NULL,
  workspace     TEXT NOT NULL DEFAULT '',
  from_name     TEXT NOT NULL DEFAULT '',
  from_masked   TEXT NOT NULL DEFAULT '',
  company       TEXT NOT NULL DEFAULT '',
  campaign_id   BIGINT,
  reply_at      TIMESTAMPTZ,
  reply_uuid    TEXT NOT NULL DEFAULT '',
  why           TEXT NOT NULL DEFAULT '',
  emails_rec    TEXT,
  recovered_at  TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS inbox_reconcile_items_status ON inbox_reconcile_items (status, updated_at DESC);
CREATE TABLE IF NOT EXISTS inbox_reconcile_runs (
  id            BIGSERIAL PRIMARY KEY,
  job_id        BIGINT,
  scope         TEXT NOT NULL,
  dry_run       BOOLEAN NOT NULL,
  workspaces    INTEGER NOT NULL DEFAULT 0,
  checked       INTEGER NOT NULL DEFAULT 0,
  conversations INTEGER NOT NULL DEFAULT 0,
  missing       INTEGER NOT NULL DEFAULT 0,
  created       INTEGER NOT NULL DEFAULT 0,
  behind        INTEGER NOT NULL DEFAULT 0,
  updated       INTEGER NOT NULL DEFAULT 0,
  unmatched     INTEGER NOT NULL DEFAULT 0,
  skipped       INTEGER NOT NULL DEFAULT 0,
  failed        JSONB NOT NULL DEFAULT '[]',
  finished_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Atlas drafts a new client's AI reply settings (Alex 2026-11-28: "Atlas can do this when we start a new client").
-- One row per round. draft = the drafted settings (hq/replier.ts form shape); base = the settings row's values
-- when drafted (on ✅ a field changed since by someone else is kept). Drafted once per client by itself; again only
-- when Alex asks (HQ) or requests changes. state: posted (card waiting), applied, rejected (❌: defaults stay),
-- changes (Alex asked for changes: the next round is posted), failed.
CREATE TABLE IF NOT EXISTS replier_drafts (
  id            BIGSERIAL PRIMARY KEY,
  ws_rec        TEXT NOT NULL,
  client        TEXT NOT NULL,
  round         INTEGER NOT NULL DEFAULT 1,
  state         TEXT NOT NULL DEFAULT 'posted',
  draft         JSONB NOT NULL,
  base          JSONB,
  row_id        TEXT,
  notes         TEXT,
  sources       JSONB NOT NULL DEFAULT '[]',
  decision_rec  TEXT,
  result        TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS replier_drafts_ws ON replier_drafts (ws_rec, id DESC);
-- Inbox redevelopment (Alex 2026-11-28: "you can see the AI-generated responses, and if you don't like one you can
-- tweak/change it"). One row per thing that happened to a reply draft, so the thread shows every version and who did
-- what: Echo wrote a draft (echo_draft; auto = it was set to send by itself), a person asked Echo to rewrite it
-- (rewrite_ask) and how that went (rewrite_done / rewrite_failed), a person sent it as is (sent), sent an edit
-- (edit_sent) or skipped it (skipped). email_record = the Airtable Emails row; text = the draft or the sent text.
-- Written by hq/draftHistory.ts (HQ routes and Echo's drafting stages); read by the HQ thread page. Sends nothing.
CREATE TABLE IF NOT EXISTS hq_draft_events (
  id            BIGSERIAL PRIMARY KEY,
  email_record  TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('echo_draft', 'rewrite_ask', 'rewrite_done', 'rewrite_failed', 'sent', 'edit_sent', 'skipped')),
  by_name       TEXT NOT NULL DEFAULT '',
  by_role       TEXT NOT NULL DEFAULT '',
  text          TEXT NOT NULL DEFAULT '',
  ask           TEXT NOT NULL DEFAULT '',
  job_id        BIGINT,
  auto          BOOLEAN NOT NULL DEFAULT false,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hq_draft_events_rec ON hq_draft_events (email_record, id);
CREATE INDEX IF NOT EXISTS hq_draft_events_asks ON hq_draft_events (kind, created_at DESC);
-- Echo learns from people's changes (HQ round 9, Alex 2026-11-29: "confirm Echo learns from edits/rewrites over time").
-- One row each time a person in HQ Inbox sends an edited version of Echo's draft (kind 'edit': echo_draft = the draft as
-- it stood, final_text = what went out) or asks Echo to rewrite it with a note (kind 'rewrite': note = the ask).
-- ws_rec = the client's Workspaces record. Echo's drafting prompt for that client includes its newest few (agents/echoLessons.ts).
-- Written by the HQ Inbox routes only; sends nothing.
CREATE TABLE IF NOT EXISTS echo_lessons (
  id            BIGSERIAL PRIMARY KEY,
  ws_rec        TEXT NOT NULL,
  email_record  TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('edit', 'rewrite')),
  echo_draft    TEXT NOT NULL DEFAULT '',
  final_text    TEXT NOT NULL DEFAULT '',
  note          TEXT NOT NULL DEFAULT '',
  by_name       TEXT NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS echo_lessons_ws ON echo_lessons (ws_rec, id DESC);

-- Echo catch-up (Alex 2026-11-28: "a reply that failed today gets drafted next run"). One row per prospect reply
-- (Emails record + reply time) Echo tried and failed to draft. Each Echo run counts one try (the same job never twice);
-- at 3 tries Echo stops retrying it (gave_up_at), the Inbox says "Echo couldn't draft: <reason>", and the Activity Log +
-- Riley (riley.collect → System Issues) are told once (reported_at). A draft that works removes the row. No prospect data.
CREATE TABLE IF NOT EXISTS echo_draft_failures (
  email_record  TEXT NOT NULL,
  reply_at      TEXT NOT NULL,
  attempts      INTEGER NOT NULL DEFAULT 0,
  last_error    TEXT NOT NULL DEFAULT '',
  last_job      BIGINT,
  gave_up_at    TIMESTAMPTZ,
  reported_at   TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (email_record, reply_at)
);
CREATE INDEX IF NOT EXISTS echo_draft_failures_gave_up ON echo_draft_failures (gave_up_at);

-- Urgent phone calls (Alex 2026-11-29: "the agent calls me when there is something urgent"). Additive and idempotent.
-- One row per urgent item (dedupe_key: each item calls once, ever). No phone number is stored anywhere: the engine
-- only ever calls / texts URGENT_CALL_TO from the server .env. status: new → called | held (quiet hours, called at
-- the end of quiet hours if still not handled) | limited (3 an hour / 10 a day reached: text only) | off (that type does
-- not call) | resolved (handled before the call) | expired | failed. call_status is Twilio's (status callback or a read).
CREATE TABLE IF NOT EXISTS hq_urgent_calls (
  id            BIGSERIAL PRIMARY KEY,
  type          TEXT NOT NULL,                 -- ready_to_sign | meeting_today | campaign_alert | client_negative | system_down | test
  agent         TEXT NOT NULL,
  dedupe_key    TEXT NOT NULL UNIQUE,
  what          TEXT NOT NULL DEFAULT '',      -- one sentence: what happened
  need          TEXT NOT NULL DEFAULT '',      -- one sentence: what is needed
  link          TEXT NOT NULL DEFAULT '',      -- HQ route (thread/rec…, report/12, agents/Riley)
  ref           TEXT,                          -- what it is about (Emails record, report id) for the "handled?" check
  meeting_at    TIMESTAMPTZ,
  status        TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','held','calling','called','limited','off','resolved','expired','failed')),
  call_after    TIMESTAMPTZ,
  call_sid      TEXT,
  call_status   TEXT,
  call_seconds  INT,
  called_at     TIMESTAMPTZ,
  audio         TEXT,                          -- agent (its own voice) | say (Twilio's voice: the audio could not be made)
  sms_status    TEXT,                          -- sent | failed | skipped
  error         TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hq_urgent_calls_open ON hq_urgent_calls (status, call_after) WHERE status IN ('new','held');
CREATE INDEX IF NOT EXISTS hq_urgent_calls_called ON hq_urgent_calls (called_at) WHERE called_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS hq_urgent_calls_sid ON hq_urgent_calls (call_sid) WHERE call_sid IS NOT NULL;
-- The owner's switches (one row): on/off, quiet hours (New York time), which types call.
CREATE TABLE IF NOT EXISTS hq_urgent_settings (
  id            INT PRIMARY KEY CHECK (id = 1),
  calls_on      BOOLEAN NOT NULL DEFAULT true,
  quiet_start   TEXT NOT NULL DEFAULT '22:00',
  quiet_end     TEXT NOT NULL DEFAULT '07:00',
  types         JSONB NOT NULL DEFAULT '{}',
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- The spoken message of one call (mp3), served once from a signed link that expires in 15 minutes, then deleted.
CREATE TABLE IF NOT EXISTS hq_urgent_audio (
  id            TEXT PRIMARY KEY,              -- 32 random hex characters
  call_id       BIGINT,
  mp3           BYTEA NOT NULL,
  expires_at    TIMESTAMPTZ NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hq_urgent_audio_expires ON hq_urgent_audio (expires_at);
-- Talk back on urgent calls (Alex 2026-11-30: "Is there a way I can talk to it?"): after the message the agent asks
-- "Anything you want to know?" and answers by phone (Twilio <Gather> speech → chatTurn, read-only). talk_clips: the
-- call's fixed phrases in the agent's voice (audio ids + their link expiry); talk_thread: the HQ chat "Phone call <date>"
-- that keeps the whole call; talk_turns: questions answered (at most 6); talk_started_at: the first question (5 minutes).
ALTER TABLE hq_urgent_calls ADD COLUMN IF NOT EXISTS talk_clips JSONB;
-- The text's full list (2026-12-01, Alex: "which campaigns?"): first line = the heading, then one line per item.
-- The call says only the first 2; the text lists every one (up to ~1,500 characters, then "+N more in HQ").
ALTER TABLE hq_urgent_calls ADD COLUMN IF NOT EXISTS sms_text TEXT;
ALTER TABLE hq_urgent_calls ADD COLUMN IF NOT EXISTS talk_thread BIGINT;
ALTER TABLE hq_urgent_calls ADD COLUMN IF NOT EXISTS talk_turns INT NOT NULL DEFAULT 0;
ALTER TABLE hq_urgent_calls ADD COLUMN IF NOT EXISTS talk_started_at TIMESTAMPTZ;
ALTER TABLE hq_urgent_calls ADD COLUMN IF NOT EXISTS talk_ended_at TIMESTAMPTZ;
-- Ada texts Alex first (Alex 2026-12-11: "then what's the point of Ada?"): a short SMS when something needs him (a
-- time-sensitive card, a client problem, something stuck), same Twilio number and same one number as urgent calls.
-- ada_texts: the owner's HQ switch (on by default). One row per text sent (or tried): item_keys = what it covered, so
-- each item is texted once, ever; every row counts toward the daily cap (ADA_TEXTS_PER_DAY) and the 30-minute gap.
ALTER TABLE hq_urgent_settings ADD COLUMN IF NOT EXISTS ada_texts BOOLEAN NOT NULL DEFAULT true;
CREATE TABLE IF NOT EXISTS hq_ada_texts (
  id            BIGSERIAL PRIMARY KEY,
  status        TEXT NOT NULL CHECK (status IN ('sent','failed')),
  item_keys     TEXT[] NOT NULL DEFAULT '{}',
  body          TEXT NOT NULL DEFAULT '',
  error         TEXT,
  sent_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hq_ada_texts_sent ON hq_ada_texts (sent_at);

-- Deploy needed (Alex 2026-11-29): what GitHub main has that the running engine does not (one row).
-- running = the commit this engine was deployed from (ENGINE_COMMIT); view = what HQ shows (titles,
-- PR numbers, who), never the GitHub token. pushed_main / pushed_running: the batch already pushed,
-- so the owner's phone gets one push per waiting batch and never twice for the same main commit.
CREATE TABLE IF NOT EXISTS hq_deploy_state (
  id              INT PRIMARY KEY CHECK (id = 1),
  running         TEXT,
  main_sha        TEXT,
  ahead_by        INT NOT NULL DEFAULT 0,
  waiting         BOOLEAN NOT NULL DEFAULT false,
  view            JSONB,
  status          TEXT,                        -- ok | unknown | off | auth | rate | error
  problem         TEXT,                        -- the last problem said in the log (said once), cleared on success
  checked_at      TIMESTAMPTZ,
  backoff_until   TIMESTAMPTZ,
  pushed_main     TEXT,
  pushed_running  TEXT,
  pushed_at       TIMESTAMPTZ,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- New-client onboarding (Atlas, Alex 2026-11-29; agents/onboarding.ts). ONE row per client: ws_rec = the client's
-- main Workspace IDs record, client_key = its name key (a second record or signal for the same client never makes a
-- second row). checklist = the 11 steps as last read from the real sources (Airtable, Close, EmailBison); quote = the
-- free Cheap Inboxes quote on the Domain Purchase Request Atlas made (dpr_rec); decision_rec = the ONE "Onboard
-- <client>" card (card_round goes up only when a closed card is reopened for a new quote). package_* = the
-- domains / inboxes to buy and where that number came from. The mailbox password is NEVER stored here: only the
-- time Atlas set it (password_set_at). reminders = the form reminders (sent from Alex's Gmail on his tap in HQ; alex_email_sends).
CREATE TABLE IF NOT EXISTS client_onboarding (
  id               SERIAL PRIMARY KEY,
  ws_rec           TEXT NOT NULL UNIQUE,
  client_key       TEXT NOT NULL UNIQUE,
  client           TEXT NOT NULL DEFAULT '',
  bison_id         INT,
  state            TEXT NOT NULL DEFAULT 'open',   -- open | done | duplicate
  checklist        JSONB NOT NULL DEFAULT '[]',
  facts            JSONB NOT NULL DEFAULT '{}',
  package_domains  INT,
  package_inboxes  INT,
  package_source   TEXT,
  package_by       TEXT,
  dpr_rec          TEXT,
  quote            JSONB,
  quote_asked_at   TIMESTAMPTZ,
  decision_rec     TEXT,
  card_round       INT NOT NULL DEFAULT 1,
  card_hash        TEXT,
  card_preview     JSONB,
  password_set_at  TIMESTAMPTZ,
  call_done_by     TEXT,
  call_done_at     TIMESTAMPTZ,
  reminders        JSONB NOT NULL DEFAULT '[]',
  duplicate        JSONB,
  warmup_end       DATE,
  started_by       TEXT NOT NULL DEFAULT '',
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- A new client's first campaign launches the day its inboxes finish warming up (Alex 2026-11-29): the plan waits
-- before the inbox step until this New York day (null = no wait).
ALTER TABLE campaign_plans ADD COLUMN IF NOT EXISTS launch_not_before DATE;
-- One run at a time per client (a sweep and an HQ press can overlap): a short claim, released at the end of the run.
ALTER TABLE client_onboarding ADD COLUMN IF NOT EXISTS busy_until TIMESTAMPTZ;
-- Echo's AI cost per reply (Alex 2026-11-29, HQ pricing calculator): the tokens of every Echo Claude call (first-reply
-- drafts, follow-ups, rewrites). Only counts, never prompt or reply text. The 'start' row marks when recording began
-- ("UNKNOWN (measuring since <date>)" until 20 drafts). hq/replyCost.ts.
CREATE TABLE IF NOT EXISTS echo_ai_usage (
  id                 BIGSERIAL PRIMARY KEY,
  kind               TEXT NOT NULL,              -- start | reply | followup | redo
  job_id             BIGINT,
  input_tokens       BIGINT NOT NULL DEFAULT 0,
  output_tokens      BIGINT NOT NULL DEFAULT 0,
  cache_read_tokens  BIGINT NOT NULL DEFAULT 0,
  cache_write_tokens BIGINT NOT NULL DEFAULT 0,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS echo_ai_usage_at ON echo_ai_usage (created_at);
INSERT INTO echo_ai_usage (kind) SELECT 'start' WHERE NOT EXISTS (SELECT 1 FROM echo_ai_usage WHERE kind = 'start');
-- Signed contract = Won in Close and Airtable (Alex 2026-11-29): one row per signed agreement (Contracts / New Client
-- Intake record), what the engine did on each side. close = done | already | planned | skipped | failed; same for sales.
-- hq/signedWon.ts.
CREATE TABLE IF NOT EXISTS hq_signed_won (
  agreement_id  TEXT PRIMARY KEY,
  label         TEXT NOT NULL DEFAULT '',
  signed_day    TEXT NOT NULL DEFAULT '',
  close_lead    TEXT NOT NULL DEFAULT '',
  close_opp     TEXT NOT NULL DEFAULT '',
  close_state   TEXT NOT NULL DEFAULT '',
  sales_rec     TEXT NOT NULL DEFAULT '',
  sales_state   TEXT NOT NULL DEFAULT '',
  note          TEXT NOT NULL DEFAULT '',
  job_id        BIGINT,
  done_at       TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Hand-built campaigns (no Atlas plan) the client approved: the engine prepares the sequence itself (Alex 2026-11-29).
-- One row per campaign and approval; state = done | failed; a failure shows "Retry prepare sequence" in HQ.
CREATE TABLE IF NOT EXISTS hq_auto_prepare (
  campaign_rec  TEXT PRIMARY KEY,
  round         TEXT NOT NULL DEFAULT '',        -- Client Review Submitted At of the approval it handled
  state         TEXT NOT NULL,
  message       TEXT NOT NULL DEFAULT '',
  tries         INT NOT NULL DEFAULT 0,
  job_id        BIGINT,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE hq_auto_prepare ADD COLUMN IF NOT EXISTS round TEXT NOT NULL DEFAULT '';
-- Hand-built campaigns also pick inboxes, build and launch by themselves after the spintax (Alex 2026-11-29): the same
-- steps as an Atlas plan (agents/campaignPlan.ts advanceToLive). One row per campaign; it starts when the engine has
-- prepared the client-approved sequence (hq_auto_prepare done) and moves spintax → warmup_wait / need_inboxes →
-- building → launching → live. Other ends: stuck (build failed or a launch check failed: error says why), manual
-- (built or launched by hand first: the engine leaves it), stopped (sent back for review: the next approval restarts it).
CREATE TABLE IF NOT EXISTS hq_auto_launch (
  campaign_rec      TEXT PRIMARY KEY,
  round             TEXT NOT NULL DEFAULT '',     -- the approval round (hq_auto_prepare.round) it belongs to
  ws_rec            TEXT NOT NULL DEFAULT '',
  client            TEXT NOT NULL DEFAULT '',
  name              TEXT NOT NULL DEFAULT '',
  state             TEXT NOT NULL,
  error             TEXT NOT NULL DEFAULT '',
  decision_rec      TEXT,
  launch_tries      INT NOT NULL DEFAULT 0,
  launch_not_before DATE,
  job_id            BIGINT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Dulcy's own campaigns approved with "Skip client approval": the engine presses Generate spintax itself (Alex 2026-11-30:
-- "Yes have it press it for me"; agents/campaignPlan.ts dulcySkipSpintax). One row per campaign. round = the skip
-- approval it answers (HQ's Skip client approval writes a new one; 'first' when approved in the Campaign Center screen);
-- state = waiting (approved, not pressed yet) | pressed | failed (message says why; press it in HQ).
CREATE TABLE IF NOT EXISTS hq_auto_spintax (
  campaign_rec  TEXT PRIMARY KEY,
  round         TEXT NOT NULL DEFAULT '',
  state         TEXT NOT NULL,
  message       TEXT NOT NULL DEFAULT '',
  job_id        BIGINT,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Agents message Alex in chat (Alex 2026-11-30: "Decisions are for bigger things. Chat for everything else: agents'
-- questions, updates."). hq/agentMessages.ts agentMessage(): an agent appends a message to its chat with a person
-- (its "inbox" thread, or a new one), unread until that person opens the chat. At most one phone push per agent per
-- 10 minutes ("Cole: 3 new"), none while the person is in HQ, none in quiet hours (held until they end).
ALTER TABLE hq_chat_threads ADD COLUMN IF NOT EXISTS inbox BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE hq_chat_messages ADD COLUMN IF NOT EXISTS proactive BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE hq_chat_messages ADD COLUMN IF NOT EXISTS kind TEXT;            -- question | update | needs_you
ALTER TABLE hq_chat_messages ADD COLUMN IF NOT EXISTS link TEXT;            -- the HQ route the message is about
ALTER TABLE hq_chat_messages ADD COLUMN IF NOT EXISTS read_at TIMESTAMPTZ;  -- proactive messages: when the person opened the chat
ALTER TABLE hq_chat_messages ADD COLUMN IF NOT EXISTS dedupe_key TEXT;      -- the same key is posted once, ever
ALTER TABLE hq_chat_messages ADD COLUMN IF NOT EXISTS push_kind TEXT;       -- the Notifications switch it belongs to
ALTER TABLE hq_chat_messages ADD COLUMN IF NOT EXISTS push_state TEXT;      -- pending | pushed | present | read | off
CREATE UNIQUE INDEX IF NOT EXISTS hq_chat_messages_dedupe ON hq_chat_messages (dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS hq_chat_messages_unread ON hq_chat_messages (thread_id) WHERE proactive AND read_at IS NULL;
CREATE INDEX IF NOT EXISTS hq_chat_messages_push ON hq_chat_messages (push_state) WHERE push_state = 'pending';
-- The last agent-message push per person and agent (the 10-minute window).
CREATE TABLE IF NOT EXISTS hq_agent_msg_push (
  user_id      INT NOT NULL REFERENCES hq_users(id) ON DELETE CASCADE,
  agent        TEXT NOT NULL,
  last_push_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (user_id, agent)
);

-- Notification settings per person (Alex 2026-11-30): more kinds, and defaults by role (owner: everything except
-- replies; member: replies only). NULL = the role's default. Member rows made before this get their defaults once.
ALTER TABLE hq_push_settings ALTER COLUMN on_decision DROP NOT NULL, ALTER COLUMN on_decision DROP DEFAULT,
  ALTER COLUMN on_agent DROP NOT NULL, ALTER COLUMN on_agent DROP DEFAULT,
  ALTER COLUMN on_urgent DROP NOT NULL, ALTER COLUMN on_urgent DROP DEFAULT,
  ALTER COLUMN on_good DROP NOT NULL, ALTER COLUMN on_good DROP DEFAULT,
  ALTER COLUMN on_step DROP NOT NULL, ALTER COLUMN on_step DROP DEFAULT;
ALTER TABLE hq_push_settings ADD COLUMN IF NOT EXISTS on_reply BOOLEAN;
ALTER TABLE hq_push_settings ADD COLUMN IF NOT EXISTS on_client BOOLEAN;
ALTER TABLE hq_push_settings ADD COLUMN IF NOT EXISTS on_error BOOLEAN;
ALTER TABLE hq_push_settings ADD COLUMN IF NOT EXISTS on_deploy BOOLEAN;
-- Desktop notifications for new replies in the Inbox (the browser's own, on a computer): NULL = the role's default.
ALTER TABLE hq_push_settings ADD COLUMN IF NOT EXISTS desktop_replies BOOLEAN;
ALTER TABLE hq_push_settings ADD COLUMN IF NOT EXISTS defaults_v INT NOT NULL DEFAULT 0;
ALTER TABLE hq_push_settings ALTER COLUMN defaults_v SET DEFAULT 2;
UPDATE hq_push_settings s SET on_decision=NULL, on_agent=NULL, on_urgent=NULL, on_good=NULL, on_step=NULL, defaults_v=2
  FROM hq_users u WHERE u.id=s.user_id AND u.role='member' AND s.defaults_v < 2;
UPDATE hq_push_settings SET defaults_v=2 WHERE defaults_v < 2;

-- Riley watches n8n errors (Alex 2026-11-30: "I never want to see an error in my email first"). One row per error
-- group (workflow + error text). The first time a group is seen (or again after a quiet day) Riley tells Alex in chat.
CREATE TABLE IF NOT EXISTS hq_riley_n8n_groups (
  key          TEXT PRIMARY KEY,
  workflow     TEXT NOT NULL,
  cause        TEXT NOT NULL,
  needs_alex   BOOLEAN NOT NULL DEFAULT false,
  runs         INT NOT NULL DEFAULT 0,
  first_at     TIMESTAMPTZ NOT NULL,
  last_at      TIMESTAMPTZ NOT NULL,
  alerted_at   TIMESTAMPTZ,
  alerts       INT NOT NULL DEFAULT 0,
  message_id   BIGINT
);
CREATE INDEX IF NOT EXISTS hq_riley_n8n_groups_alerted ON hq_riley_n8n_groups (alerted_at DESC);

-- MillionVerifier stall watch (2026-11-30; live job 32694659 sat at 97% of 822 emails for 60+ minutes). One row per
-- MillionVerifier file: the last percent seen and when it last moved. At MV_STALL_PCT+ with no move for MV_STALL_MIN
-- minutes the verify stage stops the file (free), downloads what was checked and leaves the rest out unverified.
-- stopped_at marks a file the engine stopped, so its later "canceled" status is expected and its results are reused.
CREATE TABLE IF NOT EXISTS mv_progress (
  file_id      TEXT PRIMARY KEY,
  percent      NUMERIC NOT NULL DEFAULT 0,
  status       TEXT NOT NULL DEFAULT '',
  changed_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  checked_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  stalled_min  INT,
  stopped_at   TIMESTAMPTZ,
  stop_note    TEXT,
  failures     INT NOT NULL DEFAULT 0,
  last_error   TEXT
);
-- A stopped file whose download could not be read (2026-11-30, live file 32694659): its emails are uploaded again ONCE
-- as a new file. unreadable = what MillionVerifier sent instead; retry_file_id = the new file; retry_of (on the new
-- file's row) = the stalled one, so the new file is never uploaded again.
ALTER TABLE mv_progress ADD COLUMN IF NOT EXISTS unreadable TEXT;
ALTER TABLE mv_progress ADD COLUMN IF NOT EXISTS retry_file_id TEXT;
ALTER TABLE mv_progress ADD COLUMN IF NOT EXISTS retry_of TEXT;
-- A contact MillionVerifier never checked (stalled file) is cut from the list: Contacts (Cut) shows
-- "not verified: MillionVerifier stalled". The next Verify run takes it back and checks it (only those emails).
ALTER TABLE lead_contacts ADD COLUMN IF NOT EXISTS verify_cut TEXT;
-- A contact Automated QA set aside (2026-11-30: a required value it could not fix, e.g. no Company found anywhere):
-- the reason ("QA: missing Company, not found on the website"); Contacts (Cut) shows it, the Contacts tab leaves it out.
ALTER TABLE lead_contacts ADD COLUMN IF NOT EXISTS qa_cut TEXT;

-- Client notification settings (Alex 2026-11-30: "inside the portal … they go to settings and select what notifications
-- they want … Leave them all on by default"). One row per CLIENT (the Slack channel is per client), keyed by the client
-- group's main Workspace IDs record; recs = every Workspace IDs record of that client, so any of them finds the row.
-- No row = every type on. Copied to Airtable (Workspace IDs, CLIENT_NOTIFY_PREFS_FIELD) for n8n; this table is the source.
CREATE TABLE IF NOT EXISTS client_notify_prefs (
  client_rec     TEXT PRIMARY KEY,
  recs           TEXT[] NOT NULL DEFAULT '{}',
  prefs          JSONB NOT NULL DEFAULT '{}',
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by     TEXT NOT NULL DEFAULT '',
  airtable_state TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS client_notify_prefs_recs ON client_notify_prefs USING GIN (recs);
-- Where each client LOGIN gets each notification type (Alex 2026-12-01: "for each notification type, let the client pick
-- where to get it: Text, Email, Slack, plus in the portal always"). prefs = {"<type key>": {"sms":bool,"email":bool,
-- "slack":bool}}; a missing value = the default (Slack = the client's setting above, email and text off). recs = every
-- Workspace IDs record of the login's client when saved (so the n8n check finds the row from any of them).
CREATE TABLE IF NOT EXISTS client_user_notify_prefs (
  user_id     INT PRIMARY KEY REFERENCES hq_users(id) ON DELETE CASCADE,
  client_rec  TEXT NOT NULL,
  recs        TEXT[] NOT NULL DEFAULT '{}',
  prefs       JSONB NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS client_user_notify_prefs_recs ON client_user_notify_prefs USING GIN (recs);
-- Each notification sent to a client login outside the portal (portalNotify.ts): once per row, login and channel.
-- note_id = the Client Notifications record, or "summary:<day>:<hour>" for the daily summary. Never the text.
CREATE TABLE IF NOT EXISTS client_note_sends (
  note_id   TEXT NOT NULL,
  user_id   INT NOT NULL REFERENCES hq_users(id) ON DELETE CASCADE,
  channel   TEXT NOT NULL,
  ok        BOOLEAN NOT NULL DEFAULT false,
  attempts  INT NOT NULL DEFAULT 1,
  sent_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (note_id, user_id, channel)
);
-- Client notification texts (Alex 2026-12-01, portalSms.ts): each client login's own mobile number (+1XXXXXXXXXX,
-- validated), the only number a client text ever goes to. Never logged, never in another client's API answer.
ALTER TABLE hq_users ADD COLUMN IF NOT EXISTS mobile TEXT;
ALTER TABLE hq_users DROP CONSTRAINT IF EXISTS hq_users_mobile_us;
ALTER TABLE hq_users ADD CONSTRAINT hq_users_mobile_us CHECK (mobile IS NULL OR mobile ~ '^\+1[2-9][0-9]{2}[2-9][0-9]{6}$');
CREATE INDEX IF NOT EXISTS hq_users_mobile ON hq_users (mobile) WHERE mobile IS NOT NULL;
-- The numbers already texted once (keyed by a keyed hash, not the number): the first text carries "Reply STOP to opt out".
CREATE TABLE IF NOT EXISTS client_sms_numbers (
  num_hash  TEXT PRIMARY KEY,
  first_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- The daily cap on texts per login reads this.
CREATE INDEX IF NOT EXISTS client_note_sends_user_channel ON client_note_sends (user_id, channel, sent_at);

-- Sends from chat (Alex 2026-11-30: "Cole should be able to send emails for me ... read my email"). An agent only
-- DRAFTS: one row per email shown as a card in the owner's chat with the exact To / Subject / Body. Only Alex's tap on
-- Send (POST /hq/api/chat/sends/<id>/send) moves draft → sending → sent | failed; nothing is ever sent automatically.
CREATE TABLE IF NOT EXISTS hq_chat_sends (
  id          BIGSERIAL PRIMARY KEY,
  thread_id   BIGINT,
  agent       TEXT NOT NULL,
  channel     TEXT NOT NULL CHECK (channel IN ('close','gmail')),
  payload     JSONB NOT NULL,
  status      TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','sending','sent','failed','cancelled')),
  result      TEXT NOT NULL DEFAULT '',
  created_by  BIGINT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_by  TEXT,
  decided_at  TIMESTAMPTZ
);
-- Alex's Gmail (owner only): the OAuth refresh token, sealed with ENGINE_SECRET (AES-256-GCM), one row. Never returned.
CREATE TABLE IF NOT EXISTS hq_gmail (
  id            INT PRIMARY KEY CHECK (id = 1),
  email         TEXT NOT NULL,
  sealed_token  TEXT NOT NULL,
  scopes        TEXT NOT NULL DEFAULT '',
  connected_by  TEXT NOT NULL DEFAULT '',
  connected_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Desktop alerts follow the push switches (Alex 2026-11-30): when this person's HQ tab last asked for them.
-- notify() queues desktop-only rows for someone with no phone only while a tab asked in the last 10 minutes.
ALTER TABLE hq_push_settings ADD COLUMN IF NOT EXISTS desktop_seen_at TIMESTAMPTZ;
-- Agents watch everything (Alex 2026-11-30: "All these agents should be watching for everything because they're like
-- employees"). Cole watches Alex's Gmail, Atlas the Slack client channels; a draft is still only sent by Alex's tap
-- (hq_chat_sends; 'slack' = a reply posted in the client's channel by the Dulcy bot, only on that tap).
ALTER TABLE hq_chat_sends DROP CONSTRAINT IF EXISTS hq_chat_sends_channel_check;
ALTER TABLE hq_chat_sends ADD CONSTRAINT hq_chat_sends_channel_check CHECK (channel IN ('close','gmail','slack','wise','slack_post','sms'));
-- A watch keeps one HQ chat per outside conversation (a Gmail thread, a Slack thread): its key, e.g. gmail:<thread id>.
ALTER TABLE hq_chat_threads ADD COLUMN IF NOT EXISTS watch_key TEXT;
CREATE INDEX IF NOT EXISTS hq_chat_threads_watch_key ON hq_chat_threads (user_id, agent, watch_key) WHERE watch_key IS NOT NULL;
-- One row per watch (or per Slack channel): where it got to (Gmail: the newest message time seen, ms; Slack: the
-- newest message ts; Slack events: the last hook_events id read), when it last looked and the last error (no secrets).
-- Kept in Postgres, so a watch never repeats itself or floods after a restart or deploy.
CREATE TABLE IF NOT EXISTS hq_watch_state (
  name          TEXT PRIMARY KEY,
  cursor        TEXT NOT NULL DEFAULT '',
  last_check_at TIMESTAMPTZ,
  last_ok_at    TIMESTAMPTZ,
  last_error    TEXT NOT NULL DEFAULT '',
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- "Waiting on you" means a real card (Alex 2026-11-30: "why do these say waiting on me when there is nothing waiting
-- on me"). hq/taskWaits.ts: a task shows Waiting on you only with a live open Decision (decision_rec) or HQ To-do
-- (hq_asks dedupe_key task:<id>). Anything else it waits on is said honestly: waiting_on = deploy | agent | other |
-- no_worker, waiting_label = the words HQ shows ("Waiting on deploy", "Waiting on Riley", "No worker for this agent
-- yet"), wait_since = since when (a deploy wait ends when the engine runs a commit first seen after it).
ALTER TABLE hq_agent_tasks ADD COLUMN IF NOT EXISTS waiting_on TEXT;
ALTER TABLE hq_agent_tasks ADD COLUMN IF NOT EXISTS waiting_label TEXT;
ALTER TABLE hq_agent_tasks ADD COLUMN IF NOT EXISTS wait_since TIMESTAMPTZ;
ALTER TABLE hq_agent_tasks DROP CONSTRAINT IF EXISTS hq_agent_tasks_waiting_on_check;
ALTER TABLE hq_agent_tasks ADD CONSTRAINT hq_agent_tasks_waiting_on_check CHECK (waiting_on IS NULL OR waiting_on IN ('deploy','agent','other','no_worker','failed'));
-- The agent's own estimate (its update link: eta_minutes); the bar's percentage comes only from real steps (2026-11-30).
ALTER TABLE hq_agent_tasks ADD COLUMN IF NOT EXISTS eta_at TIMESTAMPTZ;
-- The commits this engine has run, and when each was first seen (a deploy = a new row).
CREATE TABLE IF NOT EXISTS engine_commits (
  commit_sha    TEXT PRIMARY KEY,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- The cards the task sync made for Alex (one per key, never twice): task:<id>:<note hash>, won:<task ids>.
CREATE TABLE IF NOT EXISTS hq_task_cards (
  card_key     TEXT PRIMARY KEY,
  decision_rec TEXT NOT NULL,
  task_ids     BIGINT[] NOT NULL DEFAULT '{}',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Reactions and reply threads in HQ chat (Alex 2026-11-30: "react to chats with emojis and reply in threads, so we
-- could keep things more organized ... yes, no, maybe so"). hq/chatReact.ts. A reaction is one person's emoji on one
-- message (tap again = removed). The agent sees reactions next turn as feedback (👍/✅ = yes, 👎 = no), never as
-- approval of a send or spend (that stays the card tap). A reply in a thread is a message in the same chat with
-- reply_to = the message it hangs under (always the top-level one); the main chat shows "N replies" under it.
CREATE TABLE IF NOT EXISTS hq_chat_reactions (
  message_id  BIGINT NOT NULL REFERENCES hq_chat_messages(id) ON DELETE CASCADE,
  user_id     INT NOT NULL REFERENCES hq_users(id) ON DELETE CASCADE,
  emoji       TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, user_id, emoji)
);
ALTER TABLE hq_chat_messages ADD COLUMN IF NOT EXISTS reply_to BIGINT REFERENCES hq_chat_messages(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS hq_chat_messages_reply_to ON hq_chat_messages (reply_to, id) WHERE reply_to IS NOT NULL;
-- "Get phone numbers" (Alex 2026-11-30, leadlist/phones.ts): one LeadMagic mobile-finder answer per person, for every
-- list (the contact store). A person is looked up once, ever: a second list (or a second press) reuses this row and
-- pays nothing. key = 'email:<work email>' or 'li:<linkedin path>'. status found / none. verified = LeadMagic returned
-- a well-formed mobile number. The list's own contacts carry it too (lead_contacts.phone / phone_verified).
CREATE TABLE IF NOT EXISTS lead_phones (
  contact_key  TEXT PRIMARY KEY,
  email        TEXT NOT NULL DEFAULT '',
  linkedin     TEXT NOT NULL DEFAULT '',
  phone        TEXT NOT NULL DEFAULT '',
  verified     BOOLEAN NOT NULL DEFAULT false,
  status       TEXT NOT NULL CHECK (status IN ('found','none')),
  credits      NUMERIC NOT NULL DEFAULT 0,
  first_list   TEXT NOT NULL DEFAULT '',
  checked_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- "Get phone numbers" finds a missing LinkedIn profile first (2026-11-30, leadlist/phones.ts): one row per person
-- (contact_key = email:<work email>), found or none, so a search is never paid twice (this list or another).
CREATE TABLE IF NOT EXISTS lead_linkedin (
  contact_key  TEXT PRIMARY KEY,
  email        TEXT NOT NULL DEFAULT '',
  first_name   TEXT NOT NULL DEFAULT '',
  last_name    TEXT NOT NULL DEFAULT '',
  company      TEXT NOT NULL DEFAULT '',
  query        TEXT NOT NULL DEFAULT '',
  linkedin     TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL CHECK (status IN ('found','none')),
  source       TEXT NOT NULL DEFAULT 'serper',
  first_list   TEXT NOT NULL DEFAULT '',
  checked_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE lead_contacts ADD COLUMN IF NOT EXISTS phone TEXT;
ALTER TABLE lead_contacts ADD COLUMN IF NOT EXISTS phone_verified BOOLEAN;
-- Agents do routine work themselves (Alex 2026-11-30: "these agents should be able to do everything like a real
-- employee"). hq/chatWrites.ts: every safe write an agent makes from chat (a PM task done / snoozed / reassigned, its own
-- HQ task, a note on a client or lead list, a duplicate alert closed): which agent, for whom, in which chat, what, which
-- record, the value before and after, and how to undo it (null = cannot). undone_at: reversed with undo_write.
CREATE TABLE IF NOT EXISTS hq_agent_writes (
  id          BIGSERIAL PRIMARY KEY,
  agent       TEXT NOT NULL,
  user_id     BIGINT,
  by_name     TEXT NOT NULL DEFAULT '',
  thread_id   BIGINT,
  action      TEXT NOT NULL,
  target      TEXT NOT NULL,
  label       TEXT NOT NULL DEFAULT '',
  before      JSONB,
  after       JSONB,
  undo        JSONB,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  undone_at   TIMESTAMPTZ,
  undone_by   TEXT
);
CREATE INDEX IF NOT EXISTS hq_agent_writes_agent ON hq_agent_writes (agent, id DESC);
-- Payroll via Wise (Alex 2026-11-30: the same $200 every 2 weeks). hq/payroll.ts. One row per pay date, ever: Ledger's
-- one-tap card (send_id: hq_chat_sends, channel 'wise'), the status (card, paying, paid, failed, cancelled), the fixed
-- idempotency key sent to Wise as customerTransactionId (Wise returns the same transfer if asked again), and the receipt
-- (quote, transfer id, amounts; never the token). So a pay date is never paid twice.
CREATE TABLE IF NOT EXISTS hq_payroll_runs (
  run_date        DATE PRIMARY KEY,
  amount          NUMERIC(12,2) NOT NULL,
  currency        TEXT NOT NULL,
  recipient_id    TEXT NOT NULL DEFAULT '',
  recipient_name  TEXT NOT NULL DEFAULT '',
  task_ids        TEXT[] NOT NULL DEFAULT '{}',
  tasks_done      TEXT[] NOT NULL DEFAULT '{}',
  send_id         BIGINT,
  status          TEXT NOT NULL DEFAULT 'card' CHECK (status IN ('card','paying','paid','failed','cancelled')),
  idempotency_key TEXT NOT NULL,
  tries           INT NOT NULL DEFAULT 0,
  transfer_id     TEXT,
  receipt         JSONB,
  error           TEXT,
  paid_by         TEXT,
  paid_at         TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE hq_chat_sends DROP CONSTRAINT IF EXISTS hq_chat_sends_channel_check;
ALTER TABLE hq_chat_sends ADD CONSTRAINT hq_chat_sends_channel_check CHECK (channel IN ('close','gmail','slack','wise','slack_post','sms'));
-- Inbox stats are real and instant (Alex 2026-11-30: "that's so not true… is this real or not filtered in properly?").
-- hq/statsWarm.ts precomputes every 5 minutes; the page reads the snapshot (no Airtable or EmailBison call per load).
--   hq_stats_convs: the Emails fields the stats need, one row per conversation of the last 120 days (a small mirror
--     of those columns only, synced by Last Modified; Airtable stays the source of truth).
--   hq_reply_threads: each conversation's real message times from EmailBison (conversation-thread): the prospect's
--     messages and ours (sent from HQ or typed in EmailBison), read again only when the row changes (sig).
--   hq_stats_snapshots: the computed numbers per period and client (stats:<days>:<client>, emails:<days>:<client>).
CREATE TABLE IF NOT EXISTS hq_stats_convs (
  record_id   TEXT PRIMARY KEY,
  fields      JSONB NOT NULL,
  latest_at   TIMESTAMPTZ,
  synced_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS hq_reply_threads (
  email_record TEXT PRIMARY KEY,
  workspace    INT,
  reply_id     BIGINT,
  sig          TEXT NOT NULL DEFAULT '',
  prospect_at  TIMESTAMPTZ[] NOT NULL DEFAULT '{}',
  ours_at      TIMESTAMPTZ[] NOT NULL DEFAULT '{}',
  error        TEXT,
  fetched_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS hq_stats_snapshots (
  snap_key     TEXT PRIMARY KEY,
  data         JSONB NOT NULL,
  computed_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS hq_stats_state (
  k   TEXT PRIMARY KEY,
  v   TEXT NOT NULL,
  at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Campaign list goals learn from real lists (Alex, 2026-11-30: "vocational schools is a 2,000-4,000 market"; RULES.md
-- "Campaign list goals"). One row per plan, written when its list is final (approval 2): the market size (Check TAM),
-- companies pulled and usable, final leads and the goal. Atlas's planner reads the client's and the same industry's
-- rows, so a later goal rests on real history, not a guess. agents/campaignPlan.ts recordListActuals.
CREATE TABLE IF NOT EXISTS list_actuals (
  plan_id      INT PRIMARY KEY,
  ws_rec       TEXT NOT NULL,
  client       TEXT NOT NULL DEFAULT '',
  market       TEXT NOT NULL DEFAULT '',
  audience     TEXT NOT NULL DEFAULT '',
  tam          INT,
  companies    INT,
  usable       INT,
  leads        INT NOT NULL DEFAULT 0,
  goal         INT,
  lead_max     BOOLEAN NOT NULL DEFAULT false,
  recorded_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS list_actuals_ws ON list_actuals (ws_rec);
CREATE INDEX IF NOT EXISTS list_actuals_audience ON list_actuals (audience);
-- Warm-up off for bounces (2026-12-01): n8n turns EmailBison warm-up back on 24 h after a bounce pause; the old
-- "Verify Resumed Warm Up" task checked it did. One row per inbox seen with warm-up off for bounces, from when HQ first
-- saw it (known=false: it was already off when tracking began, age unknown). Row '*' = when tracking began.
-- hq/warmupWatch.ts recordBounceOff; 48 h+ = a red flag (push) and one Atlas task.
CREATE TABLE IF NOT EXISTS hq_warmup_bounce_off (
  account_rec  TEXT PRIMARY KEY,
  first_seen   TIMESTAMPTZ NOT NULL DEFAULT now(),
  known        BOOLEAN NOT NULL DEFAULT true
);
-- Cole's no-show watch (2026-12-01, hq/noShowWatch.ts): one row per Sales Data call it settled. state: held (Fathom
-- recording found; Call Held? written by us or already by Make), asked (No-show card waiting for Alex), skipped (already
-- in the Close No Show sequence), started (cole.noshow running), done (Close set to No Show + sequence started).
-- The receipt that makes cole.noshow run once per call.
CREATE TABLE IF NOT EXISTS cole_noshows (
  sales_rec     TEXT PRIMARY KEY,
  name          TEXT NOT NULL DEFAULT '',
  email         TEXT NOT NULL DEFAULT '',
  call_date     DATE,
  state         TEXT NOT NULL,
  decision_rec  TEXT,
  lead_id       TEXT,
  note          TEXT NOT NULL DEFAULT '',
  job_id        BIGINT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Auto-approve per agent (Alex 2026-11-30: "if I go on vacation for 2 days, I trust Riley to go ahead and fix
-- everything, I toggle on auto approve"). One row per agent: on/off and an optional end (until). Owner only
-- (HQ Team → the agent). hq/autoApprove.ts. Every change (and an expiry) is a row in hq_agent_autoapprove_log.
CREATE TABLE IF NOT EXISTS hq_agent_autoapprove (
  agent    TEXT PRIMARY KEY,
  is_on    BOOLEAN NOT NULL DEFAULT false,
  until    TIMESTAMPTZ,
  set_by   TEXT NOT NULL DEFAULT '',
  set_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS hq_agent_autoapprove_log (
  id       BIGSERIAL PRIMARY KEY,
  agent    TEXT NOT NULL,
  is_on    BOOLEAN NOT NULL,
  until    TIMESTAMPTZ,
  set_by   TEXT NOT NULL DEFAULT '',
  note     TEXT NOT NULL DEFAULT '',
  at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hq_agent_autoapprove_log_agent ON hq_agent_autoapprove_log (agent, at DESC);
-- The Decision cards the toggle approved (decided by "Auto-approve (Alex)"): the "Auto-approved" list on Decisions
-- and the line in Ada's morning brief.
CREATE TABLE IF NOT EXISTS hq_autoapproved (
  decision_rec TEXT PRIMARY KEY,
  agent        TEXT NOT NULL,
  title        TEXT NOT NULL DEFAULT '',
  client       TEXT NOT NULL DEFAULT '',
  action       TEXT NOT NULL DEFAULT '',
  task_id      BIGINT,
  approved_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hq_autoapproved_at ON hq_autoapproved (approved_at DESC);

-- One re-ask of a Claude call whose earlier outcome is unknown (2026-11-30: "Atlas plan 19 stopped after a deploy cut
-- off Claude"; Scribe plans 5 and 11 too). context.ts paid(): provider 'anthropic' only; counted so it never happens twice.
ALTER TABLE receipts ADD COLUMN IF NOT EXISTS reasks INT NOT NULL DEFAULT 0;

-- HQ final walkthrough (Alex 2026-12-01). Client page: "Atlas's notes on this client" (what to know: "very particular
-- about X"). Atlas's newest read (atlas_text, at most once a day) is shown unless the owner edited the box (source
-- 'owner'); the owner's text then stays. Keyed by HQ's client key. No money in Atlas's text (members read the box).
CREATE TABLE IF NOT EXISTS hq_client_notes (
  client_key  TEXT PRIMARY KEY,
  text        TEXT NOT NULL DEFAULT '',
  source      TEXT NOT NULL DEFAULT 'atlas' CHECK (source IN ('atlas','owner')),
  atlas_text  TEXT NOT NULL DEFAULT '',
  atlas_at    TIMESTAMPTZ,
  edited_by   TEXT NOT NULL DEFAULT '',
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- The interested-leads target the owner set by hand for a client that answers its own replies (else HQ computes it:
-- meetings KPI / book rate). The meetings KPI itself is the client record's own field (Airtable).
CREATE TABLE IF NOT EXISTS hq_client_kpi (
  client_key         TEXT PRIMARY KEY,
  interested_target  INT,
  set_by             TEXT NOT NULL DEFAULT '',
  set_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Finances: a note on each expense line (Alex types "$600 a year, renews 3/1"), keyed by the list and the line's name
-- without marks, lower case (line_key "company:framer"). Owner only (money). by_name 'Ledger' = Ledger's own note.
CREATE TABLE IF NOT EXISTS hq_expense_notes (
  line_key    TEXT PRIMARY KEY,
  block       TEXT NOT NULL CHECK (block IN ('company','personal')),
  name        TEXT NOT NULL,
  note        TEXT NOT NULL DEFAULT '',
  by_name     TEXT NOT NULL DEFAULT '',
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Ledger keeps the estimates current (Alex 2026-12-01): each client's last known share of the inbox bill (its inboxes
-- x the monthly inbox price) and whether it was active. When a client goes Inactive, Ledger takes its share off the
-- inbox estimate line once (applied_at) and notes it on that line. Owner only (money), internal.
CREATE TABLE IF NOT EXISTS hq_client_cost_shares (
  client_key    TEXT PRIMARY KEY,
  name          TEXT NOT NULL DEFAULT '',
  active        BOOLEAN NOT NULL DEFAULT true,
  inboxes       INT NOT NULL DEFAULT 0,
  monthly       NUMERIC NOT NULL DEFAULT 0,
  seen_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  applied_at    TIMESTAMPTZ,
  applied_note  TEXT NOT NULL DEFAULT ''
);
-- "Campaign ready for your review" sent by the engine (2026-12-01, hq/reviewNotice.ts). engine_switch_on: when a switch
-- (REVIEW_NOTICE_BY_ENGINE) was first seen on, so nothing older is ever sent (no backfill); removed when it is off.
CREATE TABLE IF NOT EXISTS engine_switch_on (
  key       TEXT PRIMARY KEY,
  on_since  TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- One row per Client Review submission the engine handled (key = the Airtable ledger key "<campaignRec>:<ISO submittedAt>").
CREATE TABLE IF NOT EXISTS review_notices (
  key           TEXT PRIMARY KEY,
  campaign_rec  TEXT NOT NULL,
  submitted_at  TIMESTAMPTZ NOT NULL,
  state         TEXT NOT NULL DEFAULT 'claimed',
  detail        JSONB NOT NULL DEFAULT '{}',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Pay-per-qualified-call billing (Ledger, Alex 2026-12-01; replaces the unfinished n8n DulcyPPCInvoice01).
-- One run per client and billing period (a rejected run frees its period and its calls). The run holds the card's facts
-- (payload), the Xero DRAFT it made and what Alex's ✅ did (status card → sending → sent / approved / paid).
CREATE TABLE IF NOT EXISTS ppc_runs (
  id                 BIGSERIAL PRIMARY KEY,
  client_rec         TEXT NOT NULL,
  client_name        TEXT NOT NULL DEFAULT '',
  period_start       DATE NOT NULL,
  period_end         DATE NOT NULL,
  status             TEXT NOT NULL DEFAULT 'card' CHECK (status IN ('card','sending','sent','approved','paid','failed','rejected')),
  mode               TEXT NOT NULL DEFAULT 'unknown',
  total              NUMERIC(12,2) NOT NULL DEFAULT 0,
  currency           TEXT NOT NULL DEFAULT '',
  calls              INT NOT NULL DEFAULT 0,
  xero_invoice_id    TEXT,
  xero_number        TEXT,
  decision_rec       TEXT,
  client_invoice_rec TEXT,
  payload            JSONB NOT NULL DEFAULT '{}',
  result             TEXT,
  decided_by         TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  done_at            TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS ppc_runs_one_per_period ON ppc_runs (client_rec, period_start, period_end) WHERE status <> 'rejected';
-- Each booked meeting (Emails record) is billed at most once, ever: the row is made with the draft; only a rejected run
-- gives its calls back.
CREATE TABLE IF NOT EXISTS ppc_billed_calls (
  email_rec   TEXT PRIMARY KEY,
  run_id      BIGINT NOT NULL REFERENCES ppc_runs(id),
  client_rec  TEXT NOT NULL,
  call_day    DATE,
  lead        TEXT NOT NULL DEFAULT '',
  amount      NUMERIC(12,2) NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Cole's verdict on a call the client marked unqualified (one review per call and recording link, ever).
CREATE TABLE IF NOT EXISTS ppc_call_reviews (
  email_rec   TEXT NOT NULL,
  link        TEXT NOT NULL,
  verdict     TEXT NOT NULL CHECK (verdict IN ('Qualified','Unqualified','Unreadable')),
  reason      TEXT NOT NULL DEFAULT '',
  quote       TEXT NOT NULL DEFAULT '',
  reviewed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (email_rec, link)
);
-- List-only plans (Alex 2026-12-02: "build the list only one, emails only"): Atlas plans the audience, Scout pulls up to
-- list_cap companies, contacts and MillionVerifier, then the plan stops at 'list_ready'. No campaign, no copy, nothing sent.
ALTER TABLE campaign_plans ADD COLUMN IF NOT EXISTS list_only BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE campaign_plans ADD COLUMN IF NOT EXISTS list_cap INT;
ALTER TABLE campaign_plans ADD COLUMN IF NOT EXISTS list_name TEXT;
-- Phone numbers on a list-only plan (Alex 2026-12-02): 'mobile' = LeadMagic Mobile Finder after Verify, 'business' = the
-- company's main number from its own website (DiscoGen, the Run Enrichment step), 'both', or 'none' (emails only).
-- Prepaid credits: no second card; the list card's ✅ is the go.
ALTER TABLE campaign_plans ADD COLUMN IF NOT EXISTS list_phones TEXT NOT NULL DEFAULT 'none';
DO $$ BEGIN
  ALTER TABLE campaign_plans ADD CONSTRAINT campaign_plans_list_phones_chk CHECK (list_phones IN ('mobile','business','both','none'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- Every card works the same on Request changes (Alex, 2026-12-02): sending notes locks the card (no Approve / Reject)
-- until the revised card comes back and replaces it. One row per Request changes: the kind of reviser, the old card as
-- it was (snapshot), the new card it was revised to (revised_to), and the start / finish times the progress estimate
-- learns from. state: working (locked) → done (revised_to set) | timeout | failed (unlocked again).
CREATE TABLE IF NOT EXISTS hq_card_revisions (
  id            BIGSERIAL PRIMARY KEY,
  decision_rec  TEXT NOT NULL,
  kind          TEXT NOT NULL,
  agent         TEXT NOT NULL DEFAULT '',
  notes         TEXT NOT NULL DEFAULT '',
  by_name       TEXT NOT NULL DEFAULT '',
  state         TEXT NOT NULL DEFAULT 'working' CHECK (state IN ('working','done','timeout','failed')),
  card          JSONB,
  ref           JSONB,
  revised_to    TEXT,
  error         TEXT,
  attempts      INT NOT NULL DEFAULT 0,
  claimed_at    TIMESTAMPTZ,
  started_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at   TIMESTAMPTZ
);
-- What the agent changed (Alex 2026-12-04: "under my message … see what changes Atlas made"), shown under the notes.
ALTER TABLE hq_card_revisions ADD COLUMN IF NOT EXISTS changes TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS hq_card_revisions_one_working ON hq_card_revisions (decision_rec) WHERE state = 'working';
CREATE INDEX IF NOT EXISTS hq_card_revisions_rec ON hq_card_revisions (decision_rec, id);
CREATE INDEX IF NOT EXISTS hq_card_revisions_to ON hq_card_revisions (revised_to);
-- Requirements are filters (Alex, 2026-12-02; leadlist/requirements.ts): a requirement DiscoLike cannot filter (e.g.
-- "1,000+ reviews"), or a softer signal (Meta pixel), is checked per company: one verdict per company per requirement,
-- so a company is never checked (paid) twice. verdict: pass | fail | unknown (unknown = kept, never invented).
-- checked_by: 'discogen' | 'discolike-vendors'.
CREATE TABLE IF NOT EXISTS lead_requirement_checks (
  list_id     TEXT NOT NULL,
  domain      TEXT NOT NULL,
  key         TEXT NOT NULL,
  verdict     TEXT NOT NULL CHECK (verdict IN ('pass','fail','unknown')),
  value       TEXT NOT NULL DEFAULT '',
  source      TEXT NOT NULL DEFAULT '',
  checked_by  TEXT NOT NULL DEFAULT '',
  checked_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (list_id, domain, key)
);
-- The decision per requirement for the card: a soft signal's "nobody cut: cutting would leave ~1,900 leads, under the
-- goal of 2,000"; '_error' = why the last check could not run.
CREATE TABLE IF NOT EXISTS lead_requirement_notes (
  list_id     TEXT NOT NULL,
  key         TEXT NOT NULL,
  note        TEXT NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (list_id, key)
);

-- AI spend (Alex 2026-12-04): one row per Claude API call the engine makes (hq/aiSpend.ts). Tokens only,
-- never prompt or answer text. Ledger's weekly money report sums it by agent, job and model.
CREATE TABLE IF NOT EXISTS ai_usage (
  id                  BIGSERIAL PRIMARY KEY,
  at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
  agent               TEXT NOT NULL,
  job                 TEXT NOT NULL,
  model               TEXT NOT NULL,
  input_tokens        INTEGER NOT NULL DEFAULT 0,
  output_tokens       INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens   INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens  INTEGER NOT NULL DEFAULT 0,
  web_searches        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ai_usage_at ON ai_usage (at);
-- OpenAI calls too (Alex 2026-12-11): images made, audio seconds heard (speech to text), characters read aloud (text to speech).
ALTER TABLE ai_usage ADD COLUMN IF NOT EXISTS images INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ai_usage ADD COLUMN IF NOT EXISTS audio_seconds REAL NOT NULL DEFAULT 0;
ALTER TABLE ai_usage ADD COLUMN IF NOT EXISTS characters INTEGER NOT NULL DEFAULT 0;
-- 2026-12-04: the portal feedback already on the Campaign when approval 2 sent it to the client (old rounds are not a new answer).
ALTER TABLE campaign_plans ADD COLUMN IF NOT EXISTS portal_feedback_seen TEXT;

-- Echo reviews every reply at once (Alex 2026-12-06, hq/replyReview.ts): one row per review job, one row per thread.
CREATE TABLE IF NOT EXISTS echo_reply_reviews (
  id           BIGSERIAL PRIMARY KEY,
  job_id       BIGINT UNIQUE,
  ws_rec       TEXT NOT NULL,
  ws_id        INTEGER NOT NULL,
  client       TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'running',  -- running | done
  total        INTEGER NOT NULL DEFAULT 0,       -- threads found (one per prospect)
  capped       BOOLEAN NOT NULL DEFAULT false,   -- more than the review reads
  counts       JSONB,
  by_name      TEXT NOT NULL DEFAULT '',
  user_id      BIGINT,
  thread_id    BIGINT,
  report_id    BIGINT,
  dry_run      BOOLEAN NOT NULL DEFAULT false,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS echo_reply_reviews_ws ON echo_reply_reviews (ws_id, id DESC);
CREATE TABLE IF NOT EXISTS echo_reply_review_rows (
  review_id   BIGINT NOT NULL REFERENCES echo_reply_reviews(id) ON DELETE CASCADE,
  row_id      TEXT NOT NULL,                      -- Airtable Emails row
  prospect    TEXT NOT NULL DEFAULT '',
  company     TEXT NOT NULL DEFAULT '',
  email       TEXT NOT NULL DEFAULT '',
  bucket      TEXT NOT NULL,
  label       TEXT NOT NULL DEFAULT '',           -- only for bucket 'other'
  reason      TEXT NOT NULL DEFAULT '',
  source      TEXT NOT NULL DEFAULT 'rule',       -- rule | ai
  last_sent   TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (review_id, row_id)
);

-- Frame.io (Content Center in the engine, Alex 2026-12-07): one row, the Adobe IMS refresh token of Alex's Frame.io
-- login, sealed with ENGINE_SECRET (AES-256-GCM, bound to "frameio"). Connected once in HQ; Adobe may rotate it on refresh.
CREATE TABLE IF NOT EXISTS hq_frameio (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  sealed_token  TEXT NOT NULL,
  account_id    TEXT NOT NULL DEFAULT '',
  account_name  TEXT NOT NULL DEFAULT '',
  connected_by  TEXT NOT NULL DEFAULT '',
  connected_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  refreshed_at  TIMESTAMPTZ
);

-- Every email the engine sends from Alex's own Gmail (Alex 2026-12-07: "make sure the email thing ... is universal";
-- "be careful not to double send"). One row per email, keyed by what it is (chat-send:<id>, free-campaign:<plan>:<round>,
-- onboarding-reminder:<id>:<n>, ppc-invoice:<run>): sending → sent | failed. A key already 'sent' is never sent again;
-- before any send, Alex's Gmail sent mail is checked for the same email (hq/sendAlexEmail.ts).
CREATE TABLE IF NOT EXISTS alex_email_sends (
  dedupe_key    TEXT PRIMARY KEY,
  to_email      TEXT NOT NULL,
  subject       TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL CHECK (status IN ('sending','sent','failed')),
  message_id    TEXT,
  thread_id     TEXT,
  from_email    TEXT,
  found_in_sent BOOLEAN NOT NULL DEFAULT false,
  error         TEXT NOT NULL DEFAULT '',
  claimed_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at       TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Cards that came back to Alex's queue after a clear failure (nothing changed). The next approval runs as a fresh job
-- (request id <base>:try<n>), so a fix made in between is actually used (Alex, 2026-12-07).
CREATE TABLE IF NOT EXISTS decision_retries (
  request_id   TEXT PRIMARY KEY,
  base         TEXT NOT NULL,
  decision_rec TEXT NOT NULL,
  error        TEXT,
  returned_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS decision_retries_base ON decision_retries (base);

-- Texts from chat (2026-12-07, Alex: "agents can also text with Close"): channel 'sms', sent from a Close number only on Alex's tap.
ALTER TABLE hq_chat_sends DROP CONSTRAINT IF EXISTS hq_chat_sends_channel_check;
ALTER TABLE hq_chat_sends ADD CONSTRAINT hq_chat_sends_channel_check CHECK (channel IN ('close','gmail','slack','wise','slack_post','sms'));

-- Airtable → Postgres copy (migration step 1, Alex 2026-12-10: "Yes start it"). Every table of the Dulcy base, read
-- only from Airtable (about 1 read a second), secret fields never copied (airtable/mirror.ts). Nothing reads it yet.
CREATE TABLE IF NOT EXISTS at_mirror (
  table_id     TEXT NOT NULL,
  rec_id       TEXT NOT NULL,
  fields       JSONB NOT NULL,
  created_time TIMESTAMPTZ,
  sweep        TEXT,
  synced_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (table_id, rec_id)
);
CREATE TABLE IF NOT EXISTS at_mirror_tables (
  table_id       TEXT PRIMARY KEY,
  name           TEXT NOT NULL DEFAULT '',
  schema         JSONB NOT NULL DEFAULT '[]',
  skipped        TEXT[] NOT NULL DEFAULT '{}',
  rows           INT NOT NULL DEFAULT 0,
  last_sync      TIMESTAMPTZ,
  last_full      TIMESTAMPTZ,
  sweep          TEXT,
  sweep_offset   TEXT,
  sweep_started  TIMESTAMPTZ,
  error          TEXT NOT NULL DEFAULT '',
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Finished Instagram story images (2026-12-10): one 1080x1920 JPEG per Story Frames row, served at a signed link.
CREATE TABLE IF NOT EXISTS story_images (
  frame_id    TEXT PRIMARY KEY,
  jpeg        BYTEA NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One story guide doc per video (2026-12-11): a video's sequences are written at the same time, so the first one
-- claims the guide here and the others wait for its link (before, each made its own doc).
CREATE TABLE IF NOT EXISTS story_guides (
  video_id    TEXT PRIMARY KEY,
  status      TEXT NOT NULL DEFAULT 'making',
  url         TEXT NOT NULL DEFAULT '',
  title       TEXT NOT NULL DEFAULT '',
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Sienna's look at each story photo (2026-12-11): the AI check (Alex in it, strangers, trading screenshot, crop)
-- and the look-alike signature, kept so a photo is checked once.
CREATE TABLE IF NOT EXISTS story_photo_checks (
  photo_id    TEXT PRIMARY KEY,
  result      JSONB,
  sig         JSONB,
  checked_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Which story uses which photo on which day (2026-12-11: no photo again within about 4 weeks). Written under a lock
-- while a sequence picks its photos, so sequences written at the same time never take the same photo.
CREATE TABLE IF NOT EXISTS story_photo_claims (
  photo_id    TEXT NOT NULL,
  seq_id      TEXT NOT NULL,
  story_date  DATE NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (photo_id, seq_id)
);
CREATE INDEX IF NOT EXISTS story_photo_claims_date ON story_photo_claims (story_date);

-- The weekly story job (2026-12-11): one row per week Sienna writes (Monday's date), its sequences and its one card.
CREATE TABLE IF NOT EXISTS story_weeks (
  monday        DATE PRIMARY KEY,
  state         TEXT NOT NULL DEFAULT 'planning',
  seq_ids       JSONB NOT NULL DEFAULT '[]'::jsonb,
  decision_rec  TEXT,
  note          TEXT NOT NULL DEFAULT '',
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Instagram story posts (2026-12-10): one row per Story Frames row the engine posted (or tried to); the claim that
-- keeps a frame from being posted twice.
CREATE TABLE IF NOT EXISTS story_posts (
  frame_id    TEXT PRIMARY KEY,
  status      TEXT NOT NULL DEFAULT 'posting',
  media_id    TEXT NOT NULL DEFAULT '',
  error       TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The Instagram login, renewed weekly (2026-12-10): sealed with ENGINE_SECRET; seed = which IG_ACCESS_TOKEN it came from.
CREATE TABLE IF NOT EXISTS ig_token (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  sealed        TEXT NOT NULL,
  seed          TEXT NOT NULL,
  refreshed_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Airtable attachments copied to the server (migration step 1, Alex 2026-12-10): one row per attachment in the copy's
-- attachment fields; the file sits at AIRTABLE_MIRROR_FILES_DIR/<att_id> once saved (airtable/mirrorFiles.ts).
CREATE TABLE IF NOT EXISTS at_mirror_files (
  att_id     TEXT PRIMARY KEY,
  table_id   TEXT NOT NULL,
  rec_id     TEXT NOT NULL,
  field_id   TEXT NOT NULL,
  filename   TEXT NOT NULL DEFAULT '',
  type       TEXT NOT NULL DEFAULT '',
  size       BIGINT,
  url        TEXT,
  url_at     TIMESTAMPTZ,
  path       TEXT,
  bytes      BIGINT,
  saved_at   TIMESTAMPTZ,
  failed_at  TIMESTAMPTZ,
  error      TEXT NOT NULL DEFAULT '',
  tries      INT NOT NULL DEFAULT 0,
  seen_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS at_mirror_files_rec ON at_mirror_files (table_id, rec_id);

-- Airtable → Postgres step 2, "agent area" (Alex 2026-12-11): Decisions, Activity Log, System Issues and Dulcy Reply
-- Agent Events, row by row (same record IDs, fields by field ID). src/agentArea/. Used only for a table whose state is
-- 'postgres' (set by `cli.js airtable-area move <table>`); until then every call still goes to Airtable.
CREATE TABLE IF NOT EXISTS agent_area (
  table_id      TEXT NOT NULL,
  rec_id        TEXT NOT NULL,
  fields        JSONB NOT NULL DEFAULT '{}',
  created_time  TIMESTAMPTZ NOT NULL DEFAULT now(),
  modified_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  origin        TEXT NOT NULL DEFAULT 'pg',  -- pg (made here) | airtable (copied at the move) | pulled | late (written to Airtable after the move)
  PRIMARY KEY (table_id, rec_id)
);
CREATE INDEX IF NOT EXISTS agent_area_mod ON agent_area (table_id, modified_at);
CREATE INDEX IF NOT EXISTS agent_area_created ON agent_area (table_id, created_time);
CREATE INDEX IF NOT EXISTS agent_area_dec_status ON agent_area ((fields->>'fldtrMYNj5kHZgtf2')) WHERE table_id = 'tbldkqPZFBxeEVqg3';
CREATE INDEX IF NOT EXISTS agent_area_dec_emails ON agent_area ((fields->>'fldfFXcrX5ZoGbVkp')) WHERE table_id = 'tbldkqPZFBxeEVqg3';
CREATE INDEX IF NOT EXISTS agent_area_act_when ON agent_area ((fields->>'fldZ6krYaZOeCmaxK')) WHERE table_id = 'tbl4DK6tEuy2ZEmbP';
CREATE INDEX IF NOT EXISTS agent_area_act_agent ON agent_area ((fields->>'fldAOwjBYPCrHZmCS')) WHERE table_id = 'tbl4DK6tEuy2ZEmbP';
CREATE INDEX IF NOT EXISTS agent_area_iss_status ON agent_area ((fields->>'fldM2brGop7OH65B7')) WHERE table_id = 'tblZvXQongRlV0vsl';
CREATE INDEX IF NOT EXISTS agent_area_iss_sig ON agent_area ((fields->>'fld6vQo2PkK7Z2pVv')) WHERE table_id = 'tblZvXQongRlV0vsl';
CREATE INDEX IF NOT EXISTS agent_area_evt_key ON agent_area ((fields->>'fldlKUsURw7f2bSRQ')) WHERE table_id = 'tblHznksXyc3DZAUu';

-- One switch per table. state 'airtable' (default, also when there is no row) or 'postgres'.
CREATE TABLE IF NOT EXISTS agent_area_tables (
  table_id     TEXT PRIMARY KEY,
  state        TEXT NOT NULL DEFAULT 'airtable',
  moved_at     TIMESTAMPTZ,
  copied       INT NOT NULL DEFAULT 0,
  caught_up    INT NOT NULL DEFAULT 0,
  late_rows    INT NOT NULL DEFAULT 0,
  last_late_at TIMESTAMPTZ,
  back_at      TIMESTAMPTZ,
  note         TEXT NOT NULL DEFAULT '',
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Rows deleted in Postgres: never brought back from the Airtable copy.
CREATE TABLE IF NOT EXISTS agent_area_gone (
  table_id TEXT NOT NULL, rec_id TEXT NOT NULL, gone_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (table_id, rec_id)
);
-- Notes on a moved table's rows (HQ chat's add_note), in place of Airtable comments.
CREATE TABLE IF NOT EXISTS agent_area_comments (
  id TEXT PRIMARY KEY, table_id TEXT NOT NULL, rec_id TEXT NOT NULL, text TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Rate limit for the agent-area link (cloud agent sessions): calls per agent per hour.
CREATE TABLE IF NOT EXISTS agent_area_calls (
  agent TEXT NOT NULL, at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agent_area_calls_at ON agent_area_calls (agent, at);
-- Campaign plans can build their list from more than one source (Alex, 2026-12-11). 'discolike' (default, as before)
-- or 'past_replies' (leads already in the client's EmailBison workspaces, from the Emails table). source_opts holds
-- that source's settings: { workspaces: number[], statuses: string[], quiet_days: number, include_free: boolean }.
ALTER TABLE campaign_plans ADD COLUMN IF NOT EXISTS list_source TEXT NOT NULL DEFAULT 'discolike';
ALTER TABLE campaign_plans ADD COLUMN IF NOT EXISTS source_opts JSONB;

-- Airtable → Postgres step 3 (Alex 2026-12-11): bridged tables (Emails, Reply Agent Events) are read from agent_area,
-- written to Airtable first, and Airtable's changes are pulled in every 30 s from bridge_cursor.
ALTER TABLE agent_area_tables ADD COLUMN IF NOT EXISTS bridge_cursor TIMESTAMPTZ;
ALTER TABLE agent_area_tables ADD COLUMN IF NOT EXISTS bridge_pulled INT NOT NULL DEFAULT 0;
ALTER TABLE agent_area_tables ADD COLUMN IF NOT EXISTS bridge_at TIMESTAMPTZ;
ALTER TABLE agent_area_tables ADD COLUMN IF NOT EXISTS bridge_error TEXT NOT NULL DEFAULT '';
-- Emails: the fields the engine and HQ filter on most (workspace, statuses, reply agent, dates, lead email).
CREATE INDEX IF NOT EXISTS agent_area_em_ws ON agent_area ((fields->>'fldCjo0mB0snziNZQ')) WHERE table_id = 'tblADFhWhTcLrl1UY';
CREATE INDEX IF NOT EXISTS agent_area_em_status ON agent_area ((fields->>'fldr2uNiscZfeCNiT')) WHERE table_id = 'tblADFhWhTcLrl1UY';
CREATE INDEX IF NOT EXISTS agent_area_em_state ON agent_area ((fields->>'fldOfNaPJfpJLcInm')) WHERE table_id = 'tblADFhWhTcLrl1UY';
CREATE INDEX IF NOT EXISTS agent_area_em_action ON agent_area ((fields->>'fldvdJBtL4ez5lbjN')) WHERE table_id = 'tblADFhWhTcLrl1UY';
CREATE INDEX IF NOT EXISTS agent_area_em_reply_at ON agent_area ((fields->>'fldb1GEPgDTyJPm2v')) WHERE table_id = 'tblADFhWhTcLrl1UY';
CREATE INDEX IF NOT EXISTS agent_area_em_meeting ON agent_area ((fields->>'fld7kOIDWTVycZtdA')) WHERE table_id = 'tblADFhWhTcLrl1UY';
CREATE INDEX IF NOT EXISTS agent_area_em_lead ON agent_area ((fields->>'fldVkWkLFCGP9O1Aw')) WHERE table_id = 'tblADFhWhTcLrl1UY';
CREATE INDEX IF NOT EXISTS agent_area_em_reply_id ON agent_area ((fields->>'fldvARFWnr4H2wC8V')) WHERE table_id = 'tblADFhWhTcLrl1UY';
-- One shared memory per agent (Alex, 2026-12-11: "If I ask Riley 'what did you fix the other day?' it should know").
-- HQ chat and the agent's routine runs (Riley, Sienna) read and write the same rows (engine/src/hq/agentMemory.ts).
-- source: chat | routine | engine | alex. kind: did | learned | decided | open. superseded_by: a newer row that replaces it.
CREATE TABLE IF NOT EXISTS agent_memory (
  id            BIGSERIAL PRIMARY KEY,
  agent         TEXT NOT NULL,
  at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  source        TEXT NOT NULL,
  kind          TEXT NOT NULL,
  title         TEXT NOT NULL,
  detail        TEXT NOT NULL DEFAULT '',
  refs          JSONB NOT NULL DEFAULT '{}',
  superseded_by BIGINT NULL
);
CREATE INDEX IF NOT EXISTS agent_memory_recent ON agent_memory (agent, at DESC);

-- Airtable step 4 (Alex 2026-12-11): the engine's bounce writer claims a new Emails row per conversation
-- (workspace:campaign:lead:mailbox) before creating it, so two runs never make the same row twice.
CREATE TABLE IF NOT EXISTS bounce_write_claims (
  conversation_key TEXT PRIMARY KEY,
  job_id           TEXT NOT NULL DEFAULT '',
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Step 4 writer 3 (2026-12-12): one untracked reply is written once, even if EmailBison sends it twice.
CREATE TABLE IF NOT EXISTS untracked_write_claims (
  reply_id   TEXT PRIMARY KEY,
  job_id     TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Step 4 (2026-12-12): Manual Emails Sent creates a thread row once per lead + campaign + mailbox (n8n's conversation_create_claims).
CREATE TABLE IF NOT EXISTS manual_create_claims (
  conversation_key TEXT PRIMARY KEY,
  job_id           TEXT NOT NULL DEFAULT '',
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
