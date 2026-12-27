#!/usr/bin/env bash
# Codex `notify` program: when a turn ends, show the popup and read the reply
# aloud in the GLaDOS voice, through the shared speaker (HarnessTools/notify/speak).
#
# Needs this at the top of ~/.codex/config.toml, above the first [table]:
#   notify = ["/home/rontero/.codex/notify.sh"]
#
# Codex passes one JSON argument. Unlike a Stop hook, this needs no trust review.

input=${!#}
field() { jq -r --arg k "$1" '.[$k] | select(. != null)' <<<"$input"; }

[[ $(field type) == agent-turn-complete ]] || exit 0
# Subagents have no client. `codex exec` is run by scripts and other agents.
client=$(field client)
[[ -z $client || $client == codex_exec ]] && exit 0

export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"
# Speed and volume for this voice are in ~/.config/speak/voices.json.
VOICE=$HOME/.local/share/speak/voices/glados_piper_medium.onnx

# Codex also takes hidden turns, such as the one that names a new session. Those
# threads are never saved, so a thread the database doesn't have is skipped. If
# the database can't be read, speak anyway.
thread=$(field thread-id)
db=$(printf '%s\n' "${CODEX_HOME:-$HOME/.codex}"/state_*.sqlite | sort -V | tail -n 1)
if row=$(sqlite3 -readonly -cmd '.timeout 2000' "$db" \
	"SELECT 'saved:' || substr(replace(coalesce(name, ''), char(10), ' '), 1, 60)
	 FROM threads WHERE id = '${thread//\'/}'" 2>/dev/null); then
	[[ -z $row ]] && exit 0
fi

# "project - session name", or only the project folder while it has no name.
name=${row#saved:}
title="$(basename "$(field cwd)")${name:+ - $name}"

text=$(field last-assistant-message)
# Add this pane to the tmux queue (prefix + O, session picker), like Claude's hook.
if [[ -n ${TMUX:-} && -n ${TMUX_PANE:-} ]]; then
	"$HOME/.claude/hooks/tmux-notifications.sh" enqueue "$thread" "Codex finished" \
		"$(tr '\n' ' ' <<<"$text" | cut -c1-200)" >/dev/null 2>&1
fi
# Detached, so quitting Codex doesn't cut the speech short.
setsid -f speak --voice "$VOICE" --category=finished --theme=codex --brief \
	"--title=$title" "--id=codex-$(field turn-id)" \
	<<<"${text:-Codex finished.}" >/dev/null 2>&1
