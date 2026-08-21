#!/bin/bash
# Claude Browser Proxy - CLI Helper
# Usage: ./claude-browser.sh [--tab <tabId>] <command> [args]
#
# Session isolation notes (why this script looks the way it does):
#   1. subscribe BEFORE publish  - the response can arrive faster than a
#      post-publish subscribe can attach, and a missed message is gone forever.
#   2. filter by request id      - the response topic is shared by every caller
#      and carries retained frames, so "read one message" reads someone else's.
#   3. pin a tabId               - one browser serves every caller; without a
#      reserved tab two callers type into the same chat.

BROKER="${CB_BROKER:-localhost}"
COMMAND_TOPIC="claude/browser/command"
RESPONSE_TOPIC="claude/browser/response"
STATE_TOPIC="claude/browser/state"
TIMEOUT="${CB_TIMEOUT:-30}"

# Tab reservation: --tab wins, else CB_TAB_ID from the environment, else none
# (extension falls back to the last-used tab, which is the unsafe shared path).
TAB_ID="${CB_TAB_ID:-}"
if [ "$1" = "--tab" ]; then
  TAB_ID="$2"
  shift 2
fi

# Unique per-invocation id so we can tell our answer from everyone else's.
new_id() {
  echo "cli_$$_$(date +%s%N)"
}

# Run one command: subscribe first, publish second, then keep only the frame
# whose id matches ours. Returns the matching JSON on stdout.
run_command() {
  local payload_body="$1"
  local id
  id="$(new_id)"

  local tab_field=""
  if [ -n "$TAB_ID" ]; then
    tab_field=",\"tabId\":$TAB_ID"
  fi
  local payload="{\"id\":\"$id\"${tab_field},${payload_body}}"

  local buf
  buf="$(mktemp -t claude-browser.XXXXXX)"

  # 1. Subscribe FIRST — before anything is published.
  mosquitto_sub -h "$BROKER" -t "$RESPONSE_TOPIC" >"$buf" 2>/dev/null &
  local sub_pid=$!
  # Give the subscription time to actually attach to the broker.
  sleep 0.3

  # 2. Now publish the command.
  mosquitto_pub -h "$BROKER" -t "$COMMAND_TOPIC" -m "$payload"

  # 3. Read until OUR id shows up (retained/foreign frames are discarded).
  local deadline=$((SECONDS + TIMEOUT))
  local match=""
  while [ $SECONDS -lt $deadline ]; do
    match="$(jq -c --arg id "$id" 'select(.id == $id)' <"$buf" 2>/dev/null | head -1)"
    if [ -n "$match" ]; then
      break
    fi
    sleep 0.2
  done

  kill "$sub_pid" 2>/dev/null
  wait "$sub_pid" 2>/dev/null
  rm -f "$buf"

  if [ -z "$match" ]; then
    echo "ERROR: timeout after ${TIMEOUT}s waiting for id=$id" >&2
    return 1
  fi
  echo "$match"
}

# Ask for browser state. State lives on its own topic now, so read it there.
read_state() {
  local id
  id="$(new_id)"
  local buf
  buf="$(mktemp -t claude-browser-state.XXXXXX)"

  mosquitto_sub -h "$BROKER" -t "$STATE_TOPIC" >"$buf" 2>/dev/null &
  local sub_pid=$!
  sleep 0.3

  local tab_field=""
  if [ -n "$TAB_ID" ]; then
    tab_field=",\"tabId\":$TAB_ID"
  fi
  mosquitto_pub -h "$BROKER" -t "$COMMAND_TOPIC" \
    -m "{\"id\":\"$id\"${tab_field},\"action\":\"get_state\"}"

  # The sidepanel polls this topic every 2s, so filter by id here too —
  # otherwise we read the poll's state instead of our own.
  local deadline=$((SECONDS + TIMEOUT))
  local match=""
  while [ $SECONDS -lt $deadline ]; do
    match="$(jq -c --arg id "$id" 'select(.id == $id)' <"$buf" 2>/dev/null | head -1)"
    if [ -n "$match" ]; then
      break
    fi
    sleep 0.2
  done

  kill "$sub_pid" 2>/dev/null
  wait "$sub_pid" 2>/dev/null
  rm -f "$buf"

  if [ -z "$match" ]; then
    echo "ERROR: timeout after ${TIMEOUT}s waiting for state id=$id" >&2
    return 1
  fi
  echo "$match"
}

case "$1" in
  url)         run_command '"action":"get_url"' ;;
  title)       run_command '"action":"get_title"' ;;
  html)        run_command '"action":"get_html"' ;;
  text)        run_command '"action":"get_text"' ;;
  selection)   run_command '"action":"get_selection"' ;;
  links)       run_command '"action":"get_links"' ;;
  images)      run_command '"action":"get_images"' ;;
  videos)      run_command '"action":"get_videos"' ;;
  screenshot)  run_command '"action":"screenshot"' ;;
  state)       read_state ;;
  tabs)        run_command '"action":"list_tabs"' ;;
  new-tab)     run_command '"action":"create_tab"' ;;
  close-tab)   run_command '"action":"close_tab"' ;;
  click)       run_command "\"action\":\"click\",\"selector\":\"$2\"" ;;
  type)        run_command "\"action\":\"type\",\"selector\":\"$2\",\"text\":\"$3\"" ;;
  scroll)      run_command "\"action\":\"scroll\",\"direction\":\"${2:-down}\"" ;;
  download)    run_command "\"action\":\"download\",\"url\":\"$2\",\"filename\":\"$3\"" ;;
  exec)        run_command "\"action\":\"execute\",\"code\":\"$2\"" ;;
  chat)        run_command "\"action\":\"chat\",\"text\":\"$2\"" ;;
  response)    run_command '"action":"get_response"' ;;
  monitor)
    echo "Monitoring MQTT topics..."
    mosquitto_sub -h "$BROKER" -t "claude/browser/#" -v
    ;;
  *)
    echo "Claude Browser Proxy CLI"
    echo ""
    echo "Usage: $0 [--tab <tabId>] <command> [args]"
    echo ""
    echo "Commands:"
    echo "  url         - Get current URL"
    echo "  title       - Get page title"
    echo "  html        - Get page HTML"
    echo "  text        - Get page text"
    echo "  selection   - Get selected text"
    echo "  links       - Get all links"
    echo "  images      - Get all images"
    echo "  videos      - Get video sources"
    echo "  screenshot  - Capture screenshot"
    echo "  state       - Get Gemini state (loading/responseCount)"
    echo "  tabs        - List Gemini tabs"
    echo "  new-tab     - Create a new Gemini tab (reserve it with --tab)"
  echo "  close-tab   - Close a tab (target it with --tab <tabId>)"
    echo "  chat <text> - Send a message to Gemini"
    echo "  response    - Get the latest Gemini answer"
    echo "  click <sel> - Click element"
    echo "  type <sel> <text> - Type text"
    echo "  scroll [dir] - Scroll (up/down/top/bottom)"
    echo "  download <url> [filename] - Download file"
    echo "  exec <code> - Execute JavaScript"
    echo "  monitor     - Watch all MQTT traffic"
    echo ""
    echo "Session isolation:"
    echo "  --tab <id>       pin every command to one tab (or export CB_TAB_ID)"
    echo "  CB_TIMEOUT=<sec> response wait, default 30"
    echo "  CB_BROKER=<host> broker host, default localhost"
    ;;
esac
