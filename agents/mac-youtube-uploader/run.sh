#!/bin/zsh
# Sienna's YouTube uploader, started by launchd every hour 9:23-21:23 (Mac time).
# Uploads only a video Alex pressed "Upload to YouTube" on in HQ (YouTube Upload (Mac) = queued:*).
#  1. Claude (Airtable + Frame.io, read and mark "uploading") prepares the job: title, description, download link.
#  2. upload.mjs downloads the video and uploads it in the uploader's own Chrome window (Playwright).
#  3. Claude (Airtable update only) saves the YouTube link and the status.
DIR="/Users/alexwoung/dulcy-agents/youtube-uploader"
CLAUDE="/Users/alexwoung/.local/bin/claude"
cd "$DIR" || exit 1
mkdir -p logs jobs work
STAMP=$(date +%Y-%m-%d_%H%M)
LOG="logs/$STAMP.log"
notify() { osascript -e "display notification \"$1\" with title \"Sienna: YouTube\""; }

# 1. Prepare (5 minutes at most).
/usr/bin/perl -e 'alarm shift; exec @ARGV' 300 "$CLAUDE" -p \
  --allowedTools "ToolSearch" \
    "mcp__claude_ai_Airtable__list_records_for_table" "mcp__claude_ai_Airtable__update_records_for_table" \
    "mcp__claude_ai_Frame_io__mandatory_init" "mcp__claude_ai_Frame_io__read_assets" \
  < prepare.md > "logs/$STAMP-prepare.txt" 2>&1
cat "logs/$STAMP-prepare.txt" > "$LOG"
if grep -q "^Nothing due" "logs/$STAMP-prepare.txt"; then rm -f "logs/$STAMP-prepare.txt" "$LOG"; exit 0; fi

JOB="jobs/$STAMP.json"
/usr/bin/awk '/^JOB_START/{f=1;next}/^JOB_END/{f=0}f' "logs/$STAMP-prepare.txt" > "$JOB"
if ! node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(!/^rec[A-Za-z0-9]{14}$/.test(j.id)) process.exit(1)' "$JOB" 2>/dev/null; then
  SUMMARY=$(grep -E "^Failed" "logs/$STAMP-prepare.txt" | head -1 | tr -d '"')
  notify "${SUMMARY:-Could not prepare the upload. Open logs/latest.log.}"
  cp "$LOG" logs/latest.log; rm -f "$JOB"; exit 1
fi
REC=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).id)' "$JOB")

# 2. Upload (2 hours at most; the script itself waits for YouTube to finish receiving the file).
/usr/bin/perl -e 'alarm shift; exec @ARGV' 7200 node upload.mjs "$JOB" >> "$LOG" 2>&1
RESULT=$(grep "^RESULT " "$LOG" | tail -1)

# 3. Record the result (5 minutes at most).
node -e '
const fs = require("fs");
const job = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
delete job.videoUrl; delete job.description;
process.stdout.write(fs.readFileSync(process.argv[1], "utf8") + "\n\nRecord id: " + job.id + "\nJob: " + JSON.stringify(job) + "\n" + (process.argv[3] || "(no RESULT line)") + "\n");
' finish.md "$JOB" "$RESULT" > "jobs/$STAMP-finish.md"
/usr/bin/perl -e 'alarm shift; exec @ARGV' 300 "$CLAUDE" -p \
  --allowedTools "ToolSearch" "mcp__claude_ai_Airtable__update_records_for_table" \
  < "jobs/$STAMP-finish.md" >> "$LOG" 2>&1
rm -f "jobs/$STAMP-finish.md" "$JOB" "logs/$STAMP-prepare.txt"
cp "$LOG" logs/latest.log

SUMMARY=$(grep -E "^(Uploaded|Failed)" "$LOG" | tail -1 | tr -d '"')
notify "${SUMMARY:-Upload finished with no clear result ($REC). Open logs/latest.log.}"
