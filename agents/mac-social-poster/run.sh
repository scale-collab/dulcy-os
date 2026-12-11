#!/bin/zsh
# Sienna X / LinkedIn scheduler (Alex 2026-12-11: "open it once and then schedule all the posts for the week").
# launchd starts it once a day (io.dulcy.sienna.social-poster.plist); the Mac wakes for it (pmset, 3:55 PM daily).
#  1. check.md (Airtable only, no Chrome): marks posts that X / LinkedIn already put out as Published and says
#     whether anything new needs scheduling. Nothing new → stop quietly, Chrome is never opened.
#  2. prompt.md (Chrome): schedules every new approved post inside X and LinkedIn at its time (their own
#     Schedule feature), and posts live anything already past its time. After that the Mac can be off.
DIR="/Users/alexwoung/dulcy-agents/social-poster"
CLAUDE="/Users/alexwoung/.local/bin/claude"
mkdir -p "$DIR/logs"
STAMP=$(date +%Y-%m-%d_%H%M)
LOG="$DIR/logs/$STAMP.log"
NOW="Mac time now: $(date '+%A %Y-%m-%d %H:%M') ($(date +%Z), UTC offset $(date +%z)). Now in UTC: $(date -u '+%Y-%m-%dT%H:%MZ')."
notify() { osascript -e "display notification \"$1\" with title \"Sienna: X / LinkedIn\""; }

# Keep the Mac awake while this runs (it may have just woken from sleep).
caffeinate -i -w $$ &

# 1. Check (5 minutes at most, no Chrome).
{ echo "$NOW"; echo; cat "$DIR/check.md"; } > "$DIR/logs/$STAMP-check.md"
/usr/bin/perl -e 'alarm shift; exec @ARGV' 300 "$CLAUDE" -p \
  --allowedTools "ToolSearch" "mcp__claude_ai_Airtable__list_records_for_table" "mcp__claude_ai_Airtable__update_records_for_table" \
  < "$DIR/logs/$STAMP-check.md" > "$LOG" 2>&1
rm -f "$DIR/logs/$STAMP-check.md"
if ! grep -q "^WORK" "$LOG"; then
  cp "$LOG" "$DIR/logs/latest.log"
  grep -q "^Nothing to do" "$LOG" || notify "Check finished with no clear result. Open logs/latest.log."
  exit 0
fi

# 2. Schedule in X and LinkedIn (30 minutes at most).
open -g -a "Google Chrome"
sleep 20
{ echo "$NOW"; echo; cat "$DIR/prompt.md"; } > "$DIR/logs/$STAMP-prompt.md"
/usr/bin/perl -e 'alarm shift; exec @ARGV' 1800 "$CLAUDE" -p --chrome \
  --allowedTools "mcp__claude-in-chrome" "ToolSearch" \
    "mcp__claude_ai_Airtable__list_records_for_table" "mcp__claude_ai_Airtable__update_records_for_table" \
  < "$DIR/logs/$STAMP-prompt.md" >> "$LOG" 2>&1
CODE=$?
rm -f "$DIR/logs/$STAMP-prompt.md"
cp "$LOG" "$DIR/logs/latest.log"

SUMMARY=$(grep -E "^(Scheduled|Posted|Failed|BLOCKED|Left)" "$LOG" | head -4 | tr -d '"' | tr '\n' ' ')
if [ "$CODE" = "142" ]; then
  SUMMARY="STOPPED after 30 minutes (time limit). Check the log and the posts in HQ."
elif [ -z "$SUMMARY" ]; then
  SUMMARY="Finished with no clear result (exit $CODE). Open logs/latest.log."
fi
notify "$SUMMARY"
exit $CODE
