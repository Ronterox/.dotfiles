#!/usr/bin/env bash
# Antigravity CLI (agy) Stop hook: when a turn ends, show the popup and read the
# reply aloud in the Mei voice, through the shared speaker
# (HarnessTools/notify/speak).
#
# agy blocks on its hooks and wants JSON on stdout, so this answers at once and
# does the work in a detached copy of itself.

if [[ ${1:-} != --detached ]]; then
	# agy's own pid, past the `sh -c` it runs hooks with.
	pid=$PPID
	while [[ $(cat "/proc/$pid/comm" 2>/dev/null) == @(sh|bash|dash) ]]; do
		pid=$(awk '/^PPid:/ { print $2 }' "/proc/$pid/status")
	done
	setsid -f "$0" --detached "$pid" >/dev/null 2>&1
	echo '{}'
	exit 0
fi

agy_pid=$2
input=$(cat)
# Not `// empty`: jq's `//` would also drop a `false`.
field() { jq -r --arg k "$1" '.[$k] | select(. != null)' <<<"$input"; }

export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"
# Speed and volume for this voice are in ~/.config/speak/voices.json.
VOICE=$HOME/.local/share/speak/voices/en_US-mei-high.onnx
# Seconds without progress before a turn that left something running is announced.
STALLED=${AGY_SPEAK_STALLED:-600}

# Ignore subagents.
id=$(field conversationId)
root=$(field rootConversationId)
[[ -n $root && $root != "$id" ]] && exit 0

# Ignore print mode (`agy -p`): a script or another agent is reading the answer.
while IFS= read -r -d '' arg; do
	[[ $arg =~ ^--?(p|print|prompt)(=|$) ]] && exit 0
done 2>/dev/null <"/proc/$agy_pid/cmdline"

transcript=$(field transcriptPath)

# The last reply since the user's last message, as {step, text}.
reply=$(tail -n 400 -- "$transcript" 2>/dev/null | jq -Rnc '
	reduce (inputs | fromjson? | objects) as $e ({};
		if $e.type == "USER_INPUT" then {}
		elif $e.type == "PLANNER_RESPONSE" and ($e.content // "" | test("\\S"))
		then {step: $e.step_index, text: $e.content}
		else . end)')
text=$(jq -r '.text // empty' <<<"$reply")
step=$(jq -r '.step // empty' <<<"$reply")

category=finished
note=
case $(field terminationReason) in
	ERROR)
		category=error
		error=$(field error)
		text=${error:0:300}
		: "${text:=agy stopped with an error.}"
		;;
	MAX_* | USER_CANCELED) category=attention ;;
esac

# Background tasks or subagents are still running. agy carries on when they
# finish and that Stop is the real one, so say nothing, unless nothing happens
# for a long time (a dev server left running never finishes).
if [[ $category != error && $(field fullyIdle) == false ]]; then
	size=$(stat -c %s -- "$transcript" 2>/dev/null)
	sleep "$STALLED"
	kill -0 "$agy_pid" 2>/dev/null || exit 0
	[[ $(stat -c %s -- "$transcript" 2>/dev/null) == "$size" ]] || exit 0
	category=attention
	note=" (still running in background)"
	# Its own key, so the real finish is still announced if it adds no new reply.
	step+=${step:+-stalled}
fi

# "project - session title", or only the project folder while it has no title.
name=$(sqlite3 -readonly "$HOME/.gemini/antigravity-cli/conversation_summaries.db" \
	"SELECT title FROM conversation_summaries WHERE conversation_id = '${id//\'/}'" 2>/dev/null)
cwd=$(readlink "/proc/$agy_pid/cwd")
title="$(basename "${cwd:-$(field cwd)}")${name:+ - $name}"

# Add this pane to the tmux queue (prefix + O, session picker), like Claude's hook.
if [[ -n ${TMUX:-} && -n ${TMUX_PANE:-} ]]; then
	case $category in
		error) event="agy stopped with an error" ;;
		attention) event="agy needs attention" ;;
		*) event="agy finished" ;;
	esac
	"$HOME/.claude/hooks/tmux-notifications.sh" enqueue "$id" "$event" \
		"$(tr '\n' ' ' <<<"$text" | cut -c1-200)" >/dev/null 2>&1
fi

# Errors have no step of their own, so they are never treated as repeats.
key=()
[[ $category != error && -n $step ]] && key=("--id=agy-$id-$step")

exec speak --voice "$VOICE" \
	"--category=$category" --theme=agy --brief "--title=$title$note" "${key[@]}" \
	<<<"${text:-agy finished.}"
