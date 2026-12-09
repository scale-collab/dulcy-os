#!/bin/zsh
# Sienna's YouTube uploader on Alex's Mac (2026-12-09: asks HQ once a minute, 8 AM-10 PM; no Claude).
#  1. Ask HQ: "anything to upload?" (GET /mac/youtube/next with the key in .key). Almost always: nothing, stop.
#  2. HQ hands over one job (title, description, video and thumbnail download links, visibility, time) and marks
#     it "uploading", so it is never uploaded twice. upload.mjs uploads it in the uploader's own Chrome window.
#  3. Tell HQ the result (POST /mac/youtube/result): HQ saves the YouTube link and the status.
DIR="/Users/alexwoung/dulcy-agents/youtube-uploader"
HQ="https://engine.dulcy.io"
cd "$DIR" || exit 1
H=$(date +%H)
(( 10#$H >= 8 && 10#$H < 22 )) || exit 0
mkdir -p logs jobs work
# One run at a time: an upload can take a while, the next minute's check just stops here.
mkdir .lock 2>/dev/null || exit 0
trap 'rmdir .lock 2>/dev/null' EXIT
[[ -s .key ]] || { echo "$(date) no .key file" >> logs/check.log; exit 1; }
KEY=$(<.key)
notify() { osascript -e "display notification \"$1\" with title \"Sienna: YouTube\""; }

STAMP=$(date +%Y-%m-%d_%H%M%S)
JOB="jobs/$STAMP.json"
CODE=$(curl -sS -m 60 -o "$JOB" -w '%{http_code}' -H "Authorization: Bearer $KEY" "$HQ/mac/youtube/next") || { rm -f "$JOB"; exit 0; }
if [[ "$CODE" != "200" ]]; then echo "$(date) HQ answered $CODE: $(head -c 300 "$JOB")" >> logs/check.log; rm -f "$JOB"; exit 0; fi
if ! node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).job; if(!j) process.exit(3); require("fs").writeFileSync(process.argv[1], JSON.stringify(j));' "$JOB" 2>/dev/null; then rm -f "$JOB"; exit 0; fi

LOG="logs/$STAMP.log"
REC=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).id)' "$JOB")
echo "Job $REC" > "$LOG"
# Upload (2 hours at most; the script itself waits for YouTube to finish receiving the file).
/usr/bin/perl -e 'alarm shift; exec @ARGV' 7200 node upload.mjs "$JOB" >> "$LOG" 2>&1
RESULT=$(grep "^RESULT " "$LOG" | tail -1 | sed 's/^RESULT //')
BODY=$(node -e '
const fs = require("fs");
const job = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
let r; try { r = JSON.parse(process.argv[2]); } catch { r = { ok: false, error: "the uploader stopped without a result (see logs/latest.log on the Mac)", mayHaveUploaded: true }; }
r.scheduleAt = job.scheduleAt || "";
process.stdout.write(JSON.stringify({ id: job.id, result: r }));
' "$JOB" "$RESULT")
for i in 1 2 3; do
  ANS=$(curl -sS -m 60 -w ' %{http_code}' -H "Authorization: Bearer $KEY" -H 'content-type: application/json' -d "$BODY" "$HQ/mac/youtube/result") && [[ "$ANS" == *" 200" ]] && break
  sleep 20
done
echo "HQ: $ANS" >> "$LOG"
cp "$LOG" logs/latest.log
rm -f "$JOB"
TITLE=$(node -e 'try{console.log(JSON.parse(process.argv[1]).result.ok?"Uploaded":"Failed")}catch{console.log("Finished")}' "$BODY")
notify "$TITLE ($REC). HQ shows the result."
