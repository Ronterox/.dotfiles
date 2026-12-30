# ~/.bashrc: executed by bash(1) for non-login shells.
# see /usr/share/doc/bash/examples/startup-files (in the package bash-doc)
# for examples

# If not running interactively, don't do anything
case $- in
    *i*) ;;
    *) return ;;
esac

# don't put duplicate lines or lines starting with space in the history.
# See bash(1) for more options
HISTCONTROL=ignoreboth:erasedups

# append to the history file, don't overwrite it
shopt -s histappend

# for setting history length see HISTSIZE and HISTFILESIZE in bash(1)
HISTSIZE=5000
HISTFILESIZE=5000

export HISTIGNORE="ls:lsd:h:history:pwd:clear:cls:hc:q:exit:cd ..:cd"

# check the window size after each command and, if necessary,
# update the values of LINES and COLUMNS.
shopt -s checkwinsize

# If set, the pattern "**" used in a pathname expansion context will
# match all files and zero or more directories and subdirectories.
#shopt -s globstar

# make less more friendly for non-text input files, see lesspipe(1)
[ -x /usr/bin/lesspipe ] && eval "$(SHELL=/bin/sh lesspipe)"

# set variable identifying the chroot you work in (used in the prompt below)
if [ -z "${debian_chroot:-}" ] && [ -r /etc/debian_chroot ]; then
    debian_chroot=$(cat /etc/debian_chroot)
fi

# set a fancy prompt (non-color, unless we know we "want" color)
case "$TERM" in
    xterm-color|*-256color) color_prompt=yes ;;
esac

# uncomment for a colored prompt, if the terminal has the capability; turned
# off by default to not distract the user: the focus in a terminal window
# should be on the output of commands, not on the prompt
force_color_prompt=yes

if [ -n "$force_color_prompt" ]; then
    if [ -x /usr/bin/tput ] && tput setaf 1 >&/dev/null; then
        # We have color support; assume it's compliant with Ecma-48
        # (ISO/IEC-6429). (Lack of such support is extremely rare, and such
        # a case would tend to support setf rather than setaf.)
        color_prompt=yes
    else
        color_prompt=
    fi
fi

parse_git_branch() { git branch --show-current 2> /dev/null; }

CYAN="\[\033[01;36m\]"
YELLOW="\[\033[01;33m\]"
BLUE="\[\033[01;34m\]"
WHITE="\[\033[00m\]"
DARK_CYAN="\[\033[00;36m\]"

if [[ -n $TMUX ]]; then
    base_path=$(tmux display-message -p "#{pane_current_path}")
    wd='~/$(tmux display-message -p "#S")${PWD#$base_path}'
else
    wd='\w'
fi

if [ "$color_prompt" = yes ]; then
    PS1="${debian_chroot:+($debian_chroot)}$CYAN[\!] $YELLOW\t $BLUE\$(parse_git_branch)($DARK_CYAN\u$BLUE)$WHITE:$BLUE$wd$WHITE\$ "
else
    PS1='${debian_chroot:+($debian_chroot)}\u@\h:\w\$ '
fi

unset color_prompt force_color_prompt wd CYAN YELLOW BLUE WHITE DARK_CYAN

# If this is an xterm set the title to user@host:dir
case "$TERM" in
    xterm*|rxvt*)
        ;;
    *)
        ;;
esac

if ! shopt -oq posix; then
    if [ -f /usr/share/bash-completion/bash_completion ]; then
        . /usr/share/bash-completion/bash_completion
    elif [ -f /etc/bash_completion ]; then
        . /etc/bash_completion
    fi
fi

# -------------------- Ricardo Settings Here ---------------------

# Lazy loading incoming...

asdf() {
	unset -f asdf
	. <(asdf completion bash)
	asdf "$@"
}

# These must exists for sure
_argc_completer() {
	unset -f _argc_completer
	. <(argc --argc-completions bash)
	_argc_completer "$@"
}

complete -F _argc_completer -o nospace -o nosort argc

# These must exists for sure
_opencode_yargs_completions() {
	unset -f _opencode_yargs_completions
	. <(opencode completion)
	_opencode_yargs_completions "$@"
}

complete -F _opencode_yargs_completions -o nospace -o nosort opencode

start() {
	unset -f start
	. <(start-tool)
	start "$@"
}

zoxide() {
	unset -f zoxide
	. <(zoxide init bash)
	zoxide "$@"
}

# ------------------- Defaults -------------------

alias ls='eza --icons --header --git'
alias ll='ls -alF'
alias la='ls -A'
alias l='ls -CF'

alias nf='echo && fastfetch && backup --show && ls && echo'
alias cls='clear && ls'
alias grep='rg'

alias stats="typefilesize && scc --cocomo-project-type 'optimal,0.4,0.85,1.2,0.35'"
alias battery='upower -i $(upower -e | grep battery) | egrep "percentage|time to empty"'
alias ny='TZ=America/New_York date'

# Zoxide
alias zz='__z -' # omg
alias z='__z' # lazy loading non override
alias z..='__z ..'

__z_cd() {
    builtin cd "$@" || return "$?"

    if [ "$_ZO_ECHO" = "1" ]; then
        echo "$PWD"
    fi
}

# Candidates, one per line as "SOURCE<TAB>DISTANCE<TAB>PATH": SOURCE 0 is local
# (DISTANCE = levels away from $PWD), 1 is the zoxide database (DISTANCE =
# -score). Rank by exact name, prefix, substring, then a database path match.
# In directory searches, a case-sensitive prefix in an immediate child beats
# a case-insensitive exact match farther away. Break ties by source, distance
# or score, then name length. Earlier keywords must appear in the path in order.
__z_rank() {
    local search_root="$1"
    shift
    Z_SEARCH_ROOT="$search_root" awk -F '\t' -v kws="$*" '
        BEGIN {
            root = ENVIRON["Z_SEARCH_ROOT"]; pwd = ENVIRON["PWD"]
            n = split(kws, kw, " "); key = kw[n]; lkey = tolower(key)
        }
        {
            src = $1; dist = $2; path = $3
            sub(/\/+$/, "", path)
            if (path == pwd || path == "" || seen[path]++) next
            base = path; sub(/.*\//, "", base)
            lbase = tolower(base); lpath = tolower(path)
            pos = 1
            for (i = 1; i < n; i++) {
                j = index(substr(lpath, pos), tolower(kw[i]))
                if (!j) next
                pos += j + length(kw[i]) - 1
            }
            child = root != "" && path == (root == "/" ? "/" : root "/") base
            if (base == key) t = 0
            else if (lbase == lkey && (child || (src == 0 && dist == 1))) t = 1
            else if (child && index(base, key) == 1) t = 2
            else if (lbase == lkey) t = 3
            else if (index(base, key) == 1) t = 4
            else if (index(lbase, lkey) == 1) t = 5
            else if (index(base, key)) t = 6
            else if (index(lbase, lkey)) t = 7
            else if (src == 1 && index(substr(lpath, pos), lkey)) t = 8
            else next
            printf "%d\t%d\t%s\t%d\t%s\n", t, src, dist, length(base), path
        }' | sort -t $'\t' -k1,1n -k2,2n -k3,3g -k4,4n | cut -f5-
}

__z_local_candidates() {
    local root="$1" key="$2"
    fdfind -t d -H -i -F --max-depth 3 --absolute-path -- "$key" "$root" 2>/dev/null |
        awk -v root="${root%/}" '{ path = $0; sub(/\/+$/, "", path); d = gsub(/\//, "/", path) - gsub(/\//, "/", root); print "0\t" d "\t" path }'
}

# Every candidate for "z KEYWORDS...": directories up to 3 levels under $PWD,
# the ancestors of $PWD, and the zoxide database.
__z_candidates() {
    local dir="$PWD" up=0
    # From / the scan would crawl the whole system for little gain.
    [ "$PWD" != / ] && __z_local_candidates "$PWD" "${*: -1}"
    while [ "$dir" != / ] && [ -n "$dir" ]; do
        dir="${dir%/*}"; up=$((up + 1))
        printf '0\t%d\t%s\n' "$up" "${dir:-/}"
    done
    zoxide query --list --score -- "$@" 2>/dev/null |
        awk '{ score = $1; sub(/^ *[^ ]+ /, ""); print "1\t" (-score) "\t" $0 }'
}

# Narrate the fallbacks on stderr, dimmed on a terminal, so a jump that came
# from a guess is never a surprise.
__z_say() {
    if [ -t 2 ]; then printf '\e[2mz: %s\e[0m\n' "$*" >&2; else printf 'z: %s\n' "$*" >&2; fi
}

# Last resort: search ~ (files too) in widening depth bands and take the best
# name match of the first band with any hit. fd's plain first hit is whatever a
# thread reaches first, often deep in some node_modules.
__z_search_home() {
    local depth hit
    for depth in 4 8 ''; do
        __z_say "searching ~ for files and folders, $([ -n "$depth" ] && echo "$depth levels deep" || echo everywhere)…"
        hit=$(fdfind -I -H -i -F ${depth:+--max-depth "$depth"} -- "${*: -1}" ~ 2>/dev/null |
            awk -v home="$HOME" '{ p = $0; sub(/\/+$/, "", p); d = gsub(/\//, "/", p) - gsub(/\//, "/", home); print "0\t" d "\t" p }' |
            __z_rank '' "$@" | head -1)
        [ -n "$hit" ] && { echo "$hit"; return; }
    done
}

# z resolution, first hit wins:
#   1. an existing path (z ../bar, z /tmp); a file path goes to its folder.
#      A partial path starting with ../ searches under the indicated ancestor first.
#   2. the ranked candidates above: local and recent-but-unvisited directories
#      win when they match better, not just when they're visited more
#   3. fuzzy match on database names, for typos/abbreviations (z dw → Downloads)
#   4. `fdfind PATTERN -H ~`, nearest best match (a file lands you in its directory)
__z() {
    local _zoxide_result dir path search_root
    if [ "$#" -eq 0 ]; then
        __z_cd ~
    elif [ "$#" -eq 1 ] && [ "$1" = '-' ]; then
        if [ -n "$OLDPWD" ]; then
            __z_cd "$OLDPWD"
        else
            echo 'zoxide: $OLDPWD is not set'
            return 1
        fi
    elif [ "$#" -eq 1 ] && [ -d "$1" ]; then
        __z_cd "$1"
    elif [ "$#" -eq 1 ] && [ -e "$1" ]; then
        __z_cd "$(dirname -- "$1")"
    else
        if [ "$#" -eq 1 ] && [[ "$1" == ../* ]]; then
            path="$1"
            while [[ "$path" == ../* ]]; do
                path="${path#../}"
            done
            search_root=$(builtin cd -- "${1%"$path"}" && printf '%s\n' "$PWD")
            set -- "$path"
        fi
        # A path that doesn't exist from here (z bin/dictate) searches like
        # the keywords "bin dictate": last part is the name, earlier parts
        # must appear in order in its path.
        local -a _z_kws=()
        while IFS= read -r dir; do
            [ -n "$dir" ] && _z_kws+=("$dir")
        done < <(printf '%s\n' "$@" | tr '/' '\n')
        [ "${#_z_kws[@]}" -gt 0 ] && set -- "${_z_kws[@]}"
        if [ -n "$search_root" ]; then
            while IFS= read -r dir; do
                [ -d "$dir" ] && { _zoxide_result="$dir"; break; }
            done < <(__z_local_candidates "$search_root" "${*: -1}" | __z_rank "$search_root" "$@")
        fi
        if [ -z "$_zoxide_result" ]; then
            while IFS= read -r dir; do
                [ -d "$dir" ] && { _zoxide_result="$dir"; break; }
            done < <(__z_candidates "$@" | __z_rank "$PWD" "$@")
        fi
        if [ -z "$_zoxide_result" ]; then
            __z_say "nothing nearby or in history, trying a fuzzy match on history…"
            _zoxide_result=$(zoxide query --list --score | fzf --delimiter / --with-nth -1 --filter "$*" | sort -hr | head -1 | awk '{print $NF}')
            [ -n "$_zoxide_result" ] && __z_say "fuzzy matched $_zoxide_result"
        fi
        if [ -z "$_zoxide_result" ]; then
            __z_say "no fuzzy match either"
            _zoxide_result=$(__z_search_home "$@")
            if [ -f "$_zoxide_result" ]; then
                __z_say "found file $_zoxide_result, going to its folder"
                _zoxide_result="${_zoxide_result%/*}"
            elif [ -n "$_zoxide_result" ]; then
                __z_say "found $_zoxide_result"
            fi
        fi
        if [ -z "$_zoxide_result" ]; then
            __z_say "no match for $*"
            return 1
        fi
        __z_cd "$_zoxide_result"
    fi
}

lsz() {
    local lscmd path dir
    lscmd="${1:-ls}" && shift
    [ $# -eq 0 ] && path="." || path="$*"
    dir=$($lscmd "$path" | fzf --height=50% --preview "cat \"$path\"/{} 2> /dev/null || tree -L 1 \"$path\"/{}")
    if [ ! "$dir" ]; then
        command cd "$path"
        return
    fi
    path="$path/$dir" && lsz "$lscmd" "$path"
}

lsa() { lsz "ls -a" "$@"; }
lc() { locate "$*" | fzf --border; }

h() {
	local cmd
    cmd=$(fc -ln 1 | awk '!seen[$0]++' | fzf --tac --prompt='Run command: ')
    [[ -z "$cmd" ]] && return

	printf '%s' "$cmd" | xclip -selection clipboard
	sleep 0.1 && xdotool key --delay 50 ctrl+shift+v
}

alias hcls='cat /dev/null > ~/.bash_history && history -c && clear && nf'
alias hlen='echo $(history | wc -l)'

alias df='duf'
alias dirsize='du -h -d 1 | sort -h' # I now use dust or ncdu, sometimes k4dirstat
alias netcheck='tmuxhs "sudo bandwhich" && gping google.com'
alias clean='tmuxhs "jdupes -r -m . && read && jdupes -r -d ." && tmuxvs "echo +7d Old && dust \$(fdfind --changed-before 7d) && read" && ncdu'

alias notrunbyshell='grep -l pam_env /etc/pam.d/*' # /etc/environment else /etc/profile
alias fontcache='sudo fc-cache -fv'
alias fixaudio='systemctl --user restart wireplumber pipewire pipewire-pulse'
alias textextract='flameshot gui --raw | tesseract stdin stdout'
alias camera='ffplay -f v4l2 -video_size 1280x720 -i /dev/video1'

hc() { h -d 1-$(calc $(hlen)-$HISTFILESIZE); } # Clear history
man() {
    local lookup
    lookup="${2:-$1}"
    command man $1 $2 || command $lookup --help | cat || command $lookup -h | cat;
}
wtf() { whatis $1 2> /dev/null; tldr $1 | cat; }

# fd -p to match full path
# fd -e to match extension
# fd -g to match glob
# fd -t to match type
# Second parameters is folder
# -i ignorecase
# -x parallalel -X for all results
# {} path (optional else is passed as | command)
# {.} path without extension
# {/} just name
# {//} parent directory
# {/.} name without extension
alias fd='fdfind'

# ------------------- File Handling -------------------

rename-correct() {
    if [ $# -lt 1 ]; then
        echo -e "\nUsage: rename-correct [files path]\n"
        return
    fi
    rename 's/ /_/g; s/([A-Z])/$1/g; $_ = lc($_)' "$@"
}

alias passes="pass bitwarden/backup | jq '.[] | {name, login}' | nvim"

# ------------------- Kitty -------------------

alias k='kitty +kitten'
# alias icat='kitty +kitten icat'
alias tconf='nvim ~/.dotfiles/.config/kitty/kitty.conf'

kitty-reload() { kill -SIGUSR1 $(pidof kitty); } # Problem: There is no kitty process, like ever

# ------------------- Apt -------------------

apti() {
    local results package
    results=$(apt-cache search "$1" | grep "$2" | awk '{print $1}')
    if [ ! "$results" ]; then
        echo "No results found!"
        return
    fi
    package=$(echo "$results" | fzf --prompt="Install: " --border --query="$*" -e)
    [ ! "$package" ] && return
    echo "Installing $package..."

    sudo apt install "$package"
}
alias aptr='apt remove'
alias aptu='apt update'
alias aptg='apt upgrade'

# ------------------- System -------------------

# memhogs [-h] [MIN_MB=50] [MIN_HOURS=1]
# Your background process trees (no terminal attached), heaviest first.
# A tree is a process sitting right under init/systemd plus all its descendants,
# so a tiny daemon holding a big headless Chrome shows its real weight.
# Each tmux pane is a tree of its own, whatever its age. Under it: the AI agents in it
# (e.g. a claude -p that agy runs) and any process of MIN_MB or more, each
# with the weight of everything below it, so these lines are part of the pane's TOTAL.
# A detached job counts under the claude (CLAUDE_PID) or pane (TMUX_PANE) that
# launched it, as long as that is still there; it is marked "detached".
#   TOTAL    RAM + swap. Idle processes get pushed to swap, so RAM alone hides them.
#   SWAP     the part of TOTAL that is in swap.
#   WHERE    the tmux session:window, or the systemd unit it lives in. A service was started on purpose;
#            "terminal" means a shell launched it and it outlived that shell,
#            so it is likely leftover (marked with <-). So is any tmux server
#            other than the default one (tmux -L/-S, usually from tests).
#   BIGGEST  the single process eating most of the tree, when it isn't the root
#            (e.g. gnome-session is really just AppCenter's update service).
# Memory shared between processes is split among them (PSS), so totals add up. For
# other users' processes only RSS is readable, which runs high.
# Colors: red >= 500MB, yellow >= 200MB; green = service, yellow = terminal.
memhogs() {
    local usage="Usage: memhogs [-h] [MIN_MB=50] [MIN_HOURS=1]
Background process trees and tmux panes by RAM + swap, heaviest first. \"<- leftover?\" marks likely strays.
  memhogs        at least 50MB and 1 hour old
  memhogs 0      any size, at least 1 hour old
  memhogs 200 6  at least 200MB and 6 hours old"
    case ${1:-} in -h|--help) echo "$usage"; return ;; esac
    local min_mb=${1:-50} min_hours=${2:-1} roots main_tmux
    if [[ ! $min_mb =~ ^[0-9]+$ || ! $min_hours =~ ^[0-9]+$ ]]; then
        echo "$usage" >&2
        return 2
    fi
    local red="" yellow="" green="" dim="" bold="" reset=""
    if [ -t 1 ]; then   # colors only when printing to a terminal
        red=$'\e[31m' yellow=$'\e[33m' green=$'\e[32m' dim=$'\e[2m' bold=$'\e[1m' reset=$'\e[0m'
    fi
    roots="1,$(pgrep -u "$USER" -x systemd | paste -sd,)"
    main_tmux=$(env -u TMUX tmux display-message -p '#{pid}' 2>/dev/null)

    printf "%s%7s %7s %6s %-8s %-22s %-26s %s%s\n" "$bold" TOTAL SWAP AGE PID NAME WHERE BIGGEST "$reset"

    # Each tree goes out as "SIZE_KB<tab>LINE_NO<tab>text" so sort can order it, then the keys are cut off.
    {
        env -u TMUX tmux list-panes -a -F '@pane #{pane_pid} #{pane_id} #{session_name}:#{window_index}' 2>/dev/null
        ps -eo pid=,ppid=,user=,tty=,etimes=,rss=,args=
    } | awk \
        -v roots="$roots" -v me="$USER" -v main_tmux="$main_tmux" \
        -v min_kb=$((min_mb * 1024)) -v min_s=$((min_hours * 3600)) \
        -v R="$red" -v Y="$yellow" -v G="$green" -v D="$dim" -v B="$bold" -v N="$reset" '

    # Readable name from a command line: the npm package if it is one,
    # "interpreter script" for node/python, else the binary name.
    function name(cmd,   tok, base) {
        sub(/node_modules\/\.bin\//, "node_modules/", cmd)
        if (match(cmd, /node_modules\/(@[^\/ ]+\/)?[^\/ ]+/))
            return substr(cmd, RSTART + 13, RLENGTH - 13)
        split(cmd, tok, " ")
        base = tok[1]; sub(/.*\//, "", base)
        if (base ~ /^[0-9.]+$/ && tok[1] ~ /claude/) return "claude"   # versioned binary
        if (base ~ /^(node|python3?|bun|bash|sh)$/ && tok[2] != "") {
            sub(/.*\//, "", tok[2])
            return base " " tok[2]
        }
        return base
    }

    # Set mem[] (RAM + swap) and swap[], in KB. PSS where we may read it, else RSS.
    function weigh(pid, rss,   f, line, tok, pss, kb) {
        f = "/proc/" pid "/smaps_rollup"
        while ((getline line < f) > 0) {
            split(line, tok, " ")
            if (tok[1] == "Pss:") pss = tok[2]
            else if (tok[1] == "SwapPss:") kb = tok[2]
        }
        close(f)
        if (pss == "") {
            f = "/proc/" pid "/status"
            while ((getline line < f) > 0)
                if (line ~ /^VmSwap:/) { split(line, tok, " "); kb = tok[2]; break }
            close(f)
        }
        swap[pid] = kb + 0; mem[pid] = (pss == "" ? rss : pss) + kb
    }

    # The systemd unit a process lives in, from the last part of /proc/PID/cgroup
    function unit_of(pid,   f, u) {
        f = "/proc/" pid "/cgroup"; getline u < f; close(f)
        sub(/.*\//, "", u)
        return u
    }

    # The variables of env[] that say who launched a process
    function read_env(pid,   f, line, eq, old_rs) {
        delete env
        f = "/proc/" pid "/environ"; old_rs = RS; RS = "\0"
        while ((getline line < f) > 0)
            if (line ~ /^(CLAUDE_PID|TMUX|TMUX_PANE|TERM)=/) { eq = index(line, "="); env[substr(line, 1, eq - 1)] = substr(line, eq + 1) }
        close(f); RS = old_rs
    }

    # The live process that launched a detached tree: its claude, else the shell of its pane; "" if gone
    function launcher(top,   c, srv) {
        c = env["CLAUDE_PID"]
        if (c != "" && (c in parent) && age[c] >= age[top]) return c   # younger: the pid was reused
        split(env["TMUX"], srv, ",")
        c = shell_of[env["TMUX_PANE"]]
        return srv[2] == main_tmux && (c in parent) && age[c] >= age[top] ? c : ""
    }

    function agent(pid,   nm) {
        nm = name(args[pid])
        return nm ~ /^(claude|codex|agy|opencode|gemini)$/ || nm ~ /^@(openai\/codex|anthropic-ai\/claude)/
    }

    # Lines for the agents and big processes below pid; the ones in between are skipped
    function branches(pid, depth,   i, c, d, k, n, list, j, tmp, nm) {
        for (i = 1; i <= kids[pid]; i++) list[++n] = kid[pid, i]
        for (i = 2; i <= n; i++)
            for (j = i; j > 1 && total[list[j]] > total[list[j-1]]; j--) { tmp = list[j]; list[j] = list[j-1]; list[j-1] = tmp }
        for (k = 1; k <= n; k++) {
            c = list[k]; d = depth
            if (total[c] >= min_kb && (mem[c] >= min_kb || agent(c) || (c in detached))) {
                nm = name(args[c])
                if (agent(c) && args[c] ~ / (-p|--print|exec)( |$)/) nm = nm (args[c] ~ / exec( |$)/ ? " exec" : " -p")
                line[++lines] = sprintf("%s %7s %5.1fh %-8s %*s%s%s", size(total[c]), human(swap_total[c]), age[c] / 3600, c, \
                    2 * depth, depth ? "└ " : "", substr(nm, 1, 40), (c in detached) ? Y " detached" N : "")
                d++
            }
            branches(c, d)
        }
    }

    # KB -> "742MB" or "2.7GB"
    function human(kb) {
        return kb >= 1048576 ? sprintf("%.1fGB", kb / 1048576) : sprintf("%dMB", kb / 1024)
    }

    # Same, padded to 7 chars and colored by size
    function size(kb,   s, c) {
        s = human(kb)
        c = kb >= 512000 ? R : kb >= 204800 ? Y : ""
        return c sprintf("%7s", s) N
    }

    BEGIN { n = split(roots, r, ","); for (i = 1; i <= n; i++) is_root[r[i]] = 1 }

    $1 == "@pane" { pid = $2; shell_of[$3] = pid; sub(/^([^ ]+ ){3}/, ""); pane[pid] = $0; next }

    {
        pid = $1
        parent[pid] = $2; owner[pid] = $3; tty[pid] = $4; age[pid] = $5
        weigh(pid, $6)
        cmd = $0; sub(/^ *([^ ]+ +){6}/, "", cmd); args[pid] = cmd
    }

    END {
        # Hang detached trees back under whoever launched them.
        for (pid in parent) {
            if (!(parent[pid] in is_root) || owner[pid] != me || (pid in is_root) || pid == main_tmux) continue
            unit = unit_of(pid)
            if (!match(unit, /-[0-9]+\.scope$/) || pid == substr(unit, RSTART + 1, RLENGTH - 7)) continue
            read_env(pid)
            # part of the desktop login (keyring, ssh-agent), not launched from a terminal
            if (unit ~ /^session-/ && !("CLAUDE_PID" in env) && !("TMUX_PANE" in env) && !("TERM" in env)) login[pid] = 1
            if ((up = launcher(pid)) != "") new_parent[pid] = up
        }
        # Only if that ends in a pane: other trees do not list what is inside them.
        for (pid in new_parent) {
            up = pid
            for (hops = 0; hops < 100 && up != "" && !(up in pane); hops++) up = (up in new_parent) ? new_parent[up] : parent[up]
            if (up in pane) detached[pid] = 1
        }
        for (pid in detached) parent[pid] = new_parent[pid]
        # Each pane stands on its own instead of under the tmux server.
        for (pid in pane) if (pid in parent) parent[pid] = 1

        # Charge every process to the top of its tree, and to all it hangs from.
        for (pid in parent) {
            if (pid in is_root) continue
            kid[parent[pid], ++kids[parent[pid]]] = pid
            for (top = pid; ; top = parent[top]) {
                total[top] += mem[pid]; swap_total[top] += swap[pid]
                if ((parent[top] in is_root) || !(parent[top] in parent)) break
            }
            if (mem[pid] > big_mem[top]) { big_mem[top] = mem[pid]; big[top] = pid }
        }

        for (top in total) {
            if (!(parent[top] in is_root) || total[top] < min_kb) continue
            if (!(top in pane) && (owner[top] != me || tty[top] != "?" || age[top] < min_s)) continue

            unit = unit_of(top)

            nm = name(args[top]); flag = ""; color = ""
            if (top in pane) {
                where = "[" pane[top] "]"; color = B
            } else if (unit ~ /\.service$/) {
                where = unit; sub(/\.service$/, "", where); color = G
            } else if (match(unit, /-[0-9]+\.scope$/)) {
                where = "terminal"; color = Y
                term_pid = substr(unit, RSTART + 1, RLENGTH - 7)
                # the terminal itself and the default tmux server are meant to be there
                if (top != term_pid && top != main_tmux && !(top in login) && !(top in new_parent)) flag = R "  <- leftover?" N
            } else {
                where = unit
            }

            biggest = ""
            if (big[top] != top)
                biggest = D name(args[big[top]]) " " int(big_mem[top] / 1024) "MB" N

            sum += total[top]
            if (flag) leftover += total[top]

            key = sprintf("%d%06d", total[top], ++trees)   # keeps the lines of a tree together
            printf "%s\t0\t%s %7s %5.1fh %-8s %-22s %s%-26s%s %s%s\n", key, size(total[top]), human(swap_total[top]),
                age[top] / 3600, top, substr(nm, 1, 22), color, substr(where, 1, 26), N, biggest, flag
            if (top in pane) {
                lines = 0; branches(top, 1)
                for (i = 1; i <= lines; i++) printf "%s\t%d\t%s\n", key, i, line[i]
            }
        }

        # key -1 sorts these after every process line
        printf "-1\t0\t%s\n", D "--------" N
        printf "-1\t1\t%s %sshown%s   %s %sleftover?%s\n", size(sum), B, N, size(leftover), R, N
    }' | sort -t$'\t' -k1,1rn -k2,2n | cut -f3-
}

# cpuhogs [-h] [MIN_CPU=5] [SECS=2]
# What is burning CPU right now, as process trees cut down to the busy branches,
# heaviest tree first. 100% = one full core.
#   NOW   CPU of the process plus everything under it, measured over SECS seconds
#         (ps only knows the average since the process started). Commands too
#         short-lived to be listed are charged to the process that ran them.
#   AVG   the process's own average since it started. NOW and AVG both near 100%
#         on something old means it has been spinning all along ("nonstop").
#   TIME  CPU time the process has used in total. Hours of it on something that
#         should be idle means it got stuck at some point, even if AVG looks low.
# Dim lines are only the way down to a hog. A tmux pane is tagged [session:window].
# A tree that lost its terminal gets a line saying who launched it, read from the
# CLAUDE_PID / TMUX_PANE it inherited. "leftover?" means that launcher is gone too.
cpuhogs() {
    local usage="Usage: cpuhogs [-h] [MIN_CPU=5] [SECS=2]
Busy process trees, heaviest first (100% = one core). \"leftover?\" marks likely strays.
  cpuhogs        at least 5%, measured over 2 seconds
  cpuhogs 50     at least 50%
  cpuhogs 1 10   at least 1%, measured over 10 seconds"
    case ${1:-} in -h|--help) echo "$usage"; return ;; esac
    local min_cpu=${1:-5} secs=${2:-2} width=200 roots main_tmux
    if [[ ! $min_cpu =~ ^[0-9]+$ || ! $secs =~ ^[1-9][0-9]*$ ]]; then
        echo "$usage" >&2
        return 2
    fi
    local red="" yellow="" green="" dim="" bold="" reset=""
    if [ -t 1 ]; then   # colors and trimming only when printing to a terminal
        red=$'\e[31m' yellow=$'\e[33m' green=$'\e[32m' dim=$'\e[2m' bold=$'\e[1m' reset=$'\e[0m'
        width=${COLUMNS:-100}
    fi
    roots="1,2,$(pgrep -u "$USER" -x systemd | paste -sd,)"   # 2 = parent of the kernel threads
    main_tmux=$(env -u TMUX tmux display-message -p '#{pid}' 2>/dev/null)

    {
        echo @panes; env -u TMUX tmux list-panes -a -F '#{pane_pid} #{pane_id} #{session_name}:#{window_index}' 2>/dev/null
        echo @before; cat /proc/uptime /proc/[0-9]*/stat 2>/dev/null
        sleep "$secs"
        echo @after; cat /proc/uptime /proc/[0-9]*/stat 2>/dev/null
        echo @ps; ps -eo pid=,user=,tty=,args=
    } | awk \
        -v roots="$roots" -v me="$USER" -v home="$HOME" -v main_tmux="$main_tmux" \
        -v min="$min_cpu" -v width="$width" -v hz="$(getconf CLK_TCK)" -v cores="$(nproc)" \
        -v R="$red" -v Y="$yellow" -v G="$green" -v D="$dim" -v B="$bold" -v N="$reset" '

    # Command line without the folder of the binary, and with ~ for $HOME
    function label(pid,   cmd, first, rest, i) {
        cmd = (pid in args) ? args[pid] : comm[pid]
        if (cmd !~ /^\//) return cmd
        first = cmd; sub(/ .*/, "", first)
        rest = substr(cmd, length(first) + 1)
        if (first ~ /claude.*\/[0-9.]+$/) first = "claude"   # versioned binary
        sub(/.*\//, "", first)
        while (i = index(rest, home "/")) rest = substr(rest, 1, i - 1) "~" substr(rest, i + length(home))
        return first rest
    }

    # Seconds -> "45s", "12m", "3.4h", "9.5d"
    function ago(s) {
        return s < 60 ? int(s) "s" : s < 3600 ? int(s / 60) "m" : s < 86400 ? sprintf("%.1fh", s / 3600) : sprintf("%.1fd", s / 86400)
    }

    # Last part of the cgroup: the systemd unit the process lives in
    function unit_of(pid,   f, u) {
        f = "/proc/" pid "/cgroup"; getline u < f; close(f)
        sub(/.*\//, "", u)
        return u
    }

    # Fill env[] with what the process was started with
    function read_env(pid,   f, line, eq, old_rs) {
        delete env
        f = "/proc/" pid "/environ"; old_rs = RS; RS = "\0"
        while ((getline line < f) > 0)
            if (eq = index(line, "=")) env[substr(line, 1, eq - 1)] = substr(line, eq + 1)
        close(f); RS = old_rs
    }

    # Who launched a tree that no longer hangs from a terminal; "" if there is nothing to tell.
    # Sets stray when that launcher is gone.
    function origin(top,   unit, term_pid, pane, claude, srv) {
        stray = 0
        if (owner[top] != me || top in is_root) return ""
        unit = unit_of(top)
        if (!match(unit, /-[0-9]+\.scope$/)) return ""
        term_pid = substr(unit, RSTART + 1, RLENGTH - 7)
        # the terminal itself and the default tmux server are meant to be there
        if (top == term_pid || top == main_tmux) return ""
        if (tty[top] != "?" && (session[top] in start)) return ""

        read_env(top)
        # part of the desktop login (keyring, ssh-agent), not launched from a terminal
        if (unit ~ /^session-/ && env["CLAUDE_PID"] == "" && env["TMUX_PANE"] == "" && !("TERM" in env)) return ""
        split(env["TMUX"], srv, ",")
        if (srv[2] == main_tmux) pane = pane_name[env["TMUX_PANE"]]
        claude = env["CLAUDE_PID"]
        if (claude != "") {
            # an older process, or the pid now belongs to something else
            if ((claude in start) && start[claude] <= start[top])
                return "started by claude " claude (pane ? " in " pane : "") ", which is still running"
            stray = 1
            return "the claude that started it has exited" (pane ? " (was in " pane ")" : "")
        }
        if (pane) return "started from " pane ", pane still open but its parent exited"
        stray = 1
        return env["TMUX_PANE"] ? "the tmux pane it came from is closed" : "the shell that started it has exited"
    }

    # Print the process and its busy children, heaviest first
    function show(pid, depth,   text, tag, plain, c, room, i, j, n, k, tmp, hot) {
        life = uptime - start[pid] / hz
        avg = life > 0 ? 100 * cpu[pid] / hz / life : 0
        if (own[pid] > big_own) { big_own = own[pid]; big = pid }

        if (pid in pane_of) { plain = plain " [" pane_of[pid] "]"; tag = tag " " B "[" pane_of[pid] "]" N }
        if (depth == 0 && (i = unit_of(pid)) ~ /\.service$/) { plain = plain " [" i "]"; tag = tag " " G "[" i "]" N }
        if (reaped[pid] >= min && reaped[pid] > own[pid] / 2) { i = " (short-lived commands)"; plain = plain i; tag = tag Y i N }
        if (own[pid] >= 80 && avg >= 80 && life >= 600) { i = " nonstop for " ago(life); plain = plain i; tag = tag R i N }

        text = label(pid)
        room = width - 40 - 2 * depth - length(plain)
        if (room < 12) room = 12
        if (length(text) > room) text = substr(text, 1, room - 1) "…"
        c = own[pid] < min ? D : own[pid] >= 80 ? R : own[pid] >= 30 ? Y : ""
        printf "%s%5d%%  %4d%%  %5s  %6s  %-8s %*s%s%s%s\n", c, total[pid] + 0.5, avg + 0.5, ago(cpu[pid] / hz), ago(life), pid, \
            2 * depth, depth ? "└ " : "", text, N, tag

        if (pid in is_root) return
        n = 0
        for (i = 1; i <= kids[pid]; i++) if (total[kid[pid, i]] >= min) hot[++n] = kid[pid, i]
        for (i = 2; i <= n; i++)
            for (j = i; j > 1 && total[hot[j]] > total[hot[j-1]]; j--) { tmp = hot[j]; hot[j] = hot[j-1]; hot[j-1] = tmp }
        for (k = 1; k <= n; k++) show(hot[k], depth + 1)
    }

    BEGIN { nroots = split(roots, r, ","); for (i = 1; i <= nroots; i++) if (r[i] != "") is_root[r[i]] = 1 }

    /^@(panes|before|after|ps)$/ { part = $0; next }

    part == "@panes" { id = $2; p = $1; sub(/^[^ ]+ [^ ]+ /, ""); pane_name[id] = $0; pane_of[p] = $0; next }

    part == "@ps" {
        p = $1; owner[p] = $2; tty[p] = $3
        sub(/^ *([^ ]+ +){3}/, ""); args[p] = $0
        next
    }

    NF == 2 { if (part == "@before") uptime0 = $1; else uptime = $1; next }

    {   # /proc/PID/stat; the name in (...) may hold spaces, so split what follows it
        p = $1; rest = $0; sub(/.*\) /, "", rest); split(rest, f, " ")
        if (part == "@before") {
            parent0[p] = f[2]; start0[p] = f[20]; cpu0[p] = f[12] + f[13]; reaped0[p] = f[14] + f[15]
        } else {
            parent[p] = f[2]; session[p] = f[4]; start[p] = f[20]; cpu[p] = f[12] + f[13]; dead[p] = f[14] + f[15]
            comm[p] = $0; sub(/^[^(]*\(/, "", comm[p]); sub(/\) [^)]*$/, "", comm[p])
        }
    }

    END {
        span = (uptime - uptime0) * hz / 100   # ticks that make 1%

        # When a process ends, its lifetime CPU moves to the parent that waited for it.
        # Take off what it had already used before we started measuring.
        for (p in parent0) if (!(p in parent)) {
            for (up = parent0[p]; (up in parent0) && !(up in parent); up = parent0[up]);
            old[up] += cpu0[p] + reaped0[p]
        }
        for (p in parent) {
            if (start0[p] != start[p]) cpu0[p] = reaped0[p] = 0   # new since the first look
            reaped[p] = (dead[p] - reaped0[p] - old[p]) / span
            # more to take off than arrived: it was orphaned first, so systemd got it
            if (reaped[p] < 0) { orphaned -= reaped[p]; reaped[p] = 0 }
            # more than the machine can do: a long job ended during the first look, its past is in here
            if (reaped[p] > cores * 100) reaped[p] = 0
        }
        for (i = nroots; i >= 1; i--) if ((p = r[i]) in parent) {   # systemd --user adopts before init does
            x = reaped[p] < orphaned ? reaped[p] : orphaned
            reaped[p] -= x; orphaned -= x
        }
        for (p in parent) {
            own[p] = (cpu[p] - cpu0[p]) / span + reaped[p]
            all += own[p]
            kid[parent[p], ++kids[parent[p]]] = p
            for (up = p; ; up = parent[up]) {
                total[up] += own[p]
                if ((up in is_root) || (parent[up] in is_root) || !(parent[up] in parent)) break
            }
        }

        n = 0
        for (p in parent)
            if (total[p] >= min && ((p in is_root) || (parent[p] in is_root) || !(parent[p] in parent))) tops[++n] = p
        for (i = 2; i <= n; i++)
            for (j = i; j > 1 && total[tops[j]] > total[tops[j-1]]; j--) { tmp = tops[j]; tops[j] = tops[j-1]; tops[j-1] = tmp }

        printf "%s%6s  %5s  %5s  %6s  %-8s %s%s\n", B, "NOW", "AVG", "TIME", "AGE", "PID", "COMMAND", N
        for (t = 1; t <= n; t++) {
            top = tops[t]; big_own = -1
            show(top, 0)
            shown += total[top]
            if ((why = origin(top)) == "") continue
            cwd = ""; cmd = "readlink /proc/" big "/cwd 2>/dev/null"; cmd | getline cwd; close(cmd)
            if (index(cwd, home) == 1) cwd = "~" substr(cwd, length(home) + 1)
            if (stray) leftover += total[top]
            printf "%40s%s%s%s\n", "", stray ? R "<- leftover? " N : "", D why, (cwd ? "; in " cwd : "") N
        }
        printf "%s------%s\n", D, N
        printf "%5d%% %sshown%s   %d%% %sleftover?%s   %d%% %swhole machine, of %d%% (%d cores)%s\n", \
            shown + 0.5, B, N, leftover + 0.5, R, N, all + 0.5, B, cores * 100, cores, N
    }'
}

# ------------------- Git -------------------

# Interesting git commands

# git authors -- Who worked on what
# git effort && git whatchanged -- It shows what its been worked on
# git count -- Number of commits
# git archive-file -- Zip without .git

# git alias
# git contrib
# git bulk
# git abort
# git clear && git clear-soft
# git ignore && git ignore-io
# git fresh-branch
# git blame && git guilt
# git info && git summary
# git local-commit
# git mr && git pr # merge request and pull request
# git obliterate # remove repository file
# git rename-#tag or branch or remote
# git repl
# git show-tree
# git squash
# git undo

alias giti='git init'
alias gitu='git pull --rebase'
gitp() {
    local branch remote
    branch=$(gitb --show-current)
    [ ! "$1" ] && remote="origin" || remote="$1"
    git push "$remote" "$branch"
}

alias gita='git add'
alias gitr='git rebase -i'
alias gitc='git commit'

alias gits='git status'
alias gitd='git diff' # remember diff-so-fancy
alias gitdf='git diff -- ":(exclude,glob)**/test*"'
alias git-global-run='find ~ -name .git -type d -exec dirname {} \; | xargs -I {} git -C {}'

gitv(){ git count | grep -o '[0-9]' | paste -sd. | awk -F. '{print (NF<3?"0.":"")$0}'; }

gitac() {
    if [ $# -eq 0 ]; then
        gita -p && gitc
        return
    fi
    printf "\n" | git-magic -ap -m "$*"
}

alias gitf='git ls-files'
alias gitfe='git fetch origin --depth=10000 $(git ls-remote -h -t origin)'
alias gitrm='git rm'

alias gitb='git branch'
alias gitbc='git checkout -b'
alias gitl='git log'

alias gitw='git worktree'
alias gitwa='git worktree add'
alias gitwr='git worktree remove'
alias gitwl='git worktree list'
git-worktree-fix() {
    # If you bare clone a local repo, the following is a origin fix:
	git config --add remote.origin.fetch "+refs/heads/*:refs/remotes/origin/*"
}

git-clone() {
    git clone --bare "$1" && z "$1.git" && git-fix && zz
}

git-worktree() {
    local folder current_branch confirm
    folder=$(basename "$PWD")
    current_branch=$(gitb --show-current)

    read -r -p "Are you sure you want to create a worktree of $folder? [y/n]: " confirm
    [ "$confirm" != "y" ] && return

    command cd .. && git-clone "$folder"
    rip "$folder" && mv "$folder.git" "$folder"

    command cd "$folder" && gitwa "$current_branch"
    echo "cd $current_branch && nvim ." > start

    command cd "$current_branch" && echo "Success!"
}

# ------------------- Github -------------------

alias gh-auth='gh auth login'
gh-open(){
    local repo
    repo=$(gh repo list -L 100 | fzf --prompt="Open Repo:" --border | awk '{print $1}')
    [ ! "$repo" ] && return
    gh repo view --web "$repo"
}

GH_BASE_URL="https://api.github.com"
GH_RAW_URL="https://raw.githubusercontent.com"

gh-lsf() {
    local user repo branch recursive
    user=$1
    repo=$2
    branch=$3
    recursive=$4
    curl -s "$GH_BASE_URL/repos/$user/$repo/git/trees/$branch?recursive=${recursive:-0}" | jq -r '.tree[] | select(.type == "blob") | .path'
}

gh-get-raw() {
    local user repo branch file
    user=$1
    repo=$2
    branch=$3
    file=$4
    curl -s "$GH_RAW_URL/$user/$repo/$branch/$file"
}

gh-gitignore() {
    local file
    file=$(gh-lsf github gitignore main | fzf --prompt="Select .gitignore:" --border)
    [ ! "$file" ] && return

    gh-get-raw github gitignore main "$file" >> .gitignore
}

# ------------------- Web Dev -------------------

server() {
    local port
    port=${1:-8080}
    echo "Setting up server on http://localhost:$port..."
    caddy file-server -r . -l ":$port" --browse
}

api() {
    local port WATCH_PID CADDY_PID
    port=${1:-2015}

    echo "Running faker on background..."
    nohup watch 'faker profile > data.json' >/dev/null 2>&1 &
    WATCH_PID=$!

    echo "Setting up api on http://localhost:$port..."
    nohup caddy file-server -r . -l ":$port" >/dev/null 2>&1 &
    CADDY_PID=$!

    read -r -p "Press any key to stop api..."
    kill $WATCH_PID $CADDY_PID 2>/dev/null || true
}

# ------------------- Parsing -------------------

# jq,yq,mq commands

jqi() {
    # while true; do
    # done
    echo "Not implement"
}

jq_schema () {
  jq -s '
    def schema:
      if type == "object" then
        map_values(schema)
      elif type == "array" then
        if length > 0 then
          # Merge all objects in array to catch all possible keys,
          # then run schema on the result
          [ add | schema ]
        else
          []
        end
      else
        type
      end;
    map(schema) | unique | .[]
  ' "$@"
}

# we can just gron + rg
alias ungron='gron --ungron'

# ------------------- Viewer -------------------

[ ! -x "$(command -v batcat)" ] && alias batcat='bat'

cat() {
    if [[ $# -eq 0 ]] || [[ ! -t 0 ]]; then
        batcat
    else
        for f in "$@"; do
            if [[ "$f" == *.md ]]; then
                glow -w "$COLUMNS" -p "$f"
            else
                batcat "$f"
            fi
        done
    fi
}

alias icat='timg'
alias asciicat='img2txt'
alias asciinematogif='agg'
# Markdown Command
alias slides-generate='bunx @marp-team/marp-cli@latest --pdf --theme gaia'
# Mermaid Command

# ------------------- ffmpeg  -------------------

alias record-low='record --low'
alias record-silent='record --silent'

# ------------------- Search -------------------

alias browser='uvx --with pyqt6,pyqt6-webengine qutebrowser'

asmr() {
	jq -r '.. | objects | select(.title? | strings | test("asmr"; "i")) | (.url // .source)' \
		~/Backups/youtube/playlists/liked-videos.json | shuf | head -1
}

ytlink () {
    cat $(ls --absolute ~/Backups/youtube/playlists/ | shuf | head -1) | jq -r '.. | .url? // empty' | shuf | head -1
}


bang() {
	local opts selected search
	opts="--gb --np --unsafe"
    if [ -z "$1" ]; then
        selected="$(xh -b https://duckduckgo.com/bang.js | jq -c '.[] | {s,t}' | fzf --prompt="Bang!")"
        if [ -n "$selected" ]; then
            read -r -p "Searching $(echo "$selected" | jq -r '.s'): " search
            ddgr $opts "!$(echo "$selected" | jq -r '.t') $search"
        fi
    else
		if [ $# -gt 1 ]; then
			ddgr $opts "!ddg $*" && ddgr $opts "!$*"
		else
			ddgr $opts "!$*"
		fi
    fi
}

search() {
	local provider inp
	if [ $# -eq 0 ]; then
		provider=$(s -l | fzf --prompt="Search provider: " --border)
		[[ -z $provider ]] && return

		inp=$(gum input --placeholder="Search on $provider...")
		[[ -z $inp ]] && return

		s -p "$provider" "$inp"
		return
	fi

	if [ $# -eq 1 ]; then
		bang "$@"
		return
	fi

	bang "$@"
	if gum confirm "Ask AI?" --default=0; then
		opencode run "$@"
	fi
}

alias ?='search'

# ------------------- Rust -------------------

export PATH="$HOME/.cargo/bin:$PATH"

cargo-clean-cache() { rip -i ~/.cargo/registry/index/* ~/.cargo/.package-cache; }

# ------------------- LLMs/AI -------------------

export PATH=/usr/local/cuda/bin:$PATH

alias dsh='bunx @deepseek-ai/dsh'

alias skills='bunx skills'
alias ping-telegram='pingme telegram --token $(pass show telegram/token/teto) --channel $(pass show telegram/id/me) --msg'
alias watch-files='fswatch -r -x --event Created --event Updated --event Removed --event Renamed --event AttributeModified .'

alias ptn='uvx ptn' # cloudflare web terminal

# ------------------- Java -------------------

javarun() { javac $1.java && java $1;  }

javajdk() {
    sudo update-alternatives --config java && sudo update-alternatives --config javac
    java -version && javac -version
}

alias javaclean='rip *.class'
alias javainstall='apti openjdk-*'

# ------------------- Agent CLI  -------------------

gemini() { GEMINI_TOKEN_TTL_MIN=1440 command gemini "$@"; }

lcli() {
    local url ctx
    url="$1"
    ctx="$2"
    echo "llama-cli -hf $url -ngl 99 --flash-attn auto -t 6 -c $ctx -b 512 --ubatch-size 128 --mlock"
    echo "llama-server -hf $url -ngl 99 --flash-attn auto -t 6 -c $ctx -b 512 --ubatch-size 128 --mlock"
}

sshproxy() {
	local port user host
	port=${PORT:-$1}
	user=${USER:-root}
	host=${HOST:-localhost}
	echo "Connecting to $user@$host:$port..."
	autossh -L "$port:localhost:$port" "$user@$host" -N
}

# Terminal styles for cc's menus. _cc_fzf exports every CC_* variable so fzf's preview shells see them too.
CC_RESET=$'\e[0m' CC_BOLD=$'\e[1m'
CC_GRAY=$'\e[38;5;244m' CC_DARKGRAY=$'\e[38;5;240m'
CC_GREEN=$'\e[38;5;114m' CC_RED=$'\e[38;5;203m' CC_ORANGE=$'\e[38;5;214m'
CC_SKY=$'\e[38;5;75m' CC_SALMON=$'\e[38;5;209m' CC_TEAL=$'\e[38;5;80m'
CC_PURPLE=$'\e[38;5;141m' CC_BLUE=$'\e[38;5;33m' CC_PINK=$'\e[38;5;176m'

# fzf with the look shared by cc's menus (a tmux popup when inside tmux).
_cc_fzf() (
    export "${!CC_@}"
    fzf --ansi --layout=reverse --style=full --info=inline-right \
        --height=90% --tmux=center,90%,80% --with-shell='bash -c' \
        --delimiter=$'\t' --with-nth=1 \
        --pointer='▌' --marker='✓' --prompt='❯ ' --gutter=' ' --bind 'change:first' \
        --preview-window='right,45%,wrap,<60(down,55%,wrap)' \
        --color='fg:#bfbdb6,fg+:#e6e1cf,bg+:#1f2733,gutter:-1,query:#e6e1cf' \
        --color='hl:#e6b450:bold,hl+:#ffb454:bold,prompt:#59c2ff,pointer:#ffb454' \
        --color='marker:#aad94c,spinner:#e6b450,info:#5c6773,border:#2d3640' \
        --color='label:#e6b450:bold,header:#f07178,footer:#5c6773' \
        "$@"
)

# _cc_rows OUT GROUP COLOR "command  # description"...
# Appends menu rows to array OUT: display, command, description, group, where-installed.
# COLOR is one of the CC_* styles above.
_cc_rows() {
    local -n _rows=$1
    local group=$2 color=$3 e cmd desc w where glyph tone
    shift 3
    for e in "$@"; do
        cmd=${e%%  # *} desc=-
        [[ $e == *"  # "* ]] && desc=${e#*  # }
        w=$cmd
        while [[ $w =~ ^[A-Za-z_][A-Za-z0-9_]*=[^\ ]*\ (.*) ]]; do w=${BASH_REMATCH[1]}; done
        w=${w%% *}
        case $(type -t "$w") in
            alias) where="alias → ${BASH_ALIASES[$w]}" ;;
            function) where="shell function" ;;
            file) where=$(type -P "$w") ;;
            *) where=missing ;;
        esac
        if [[ $where == missing ]]; then glyph="$CC_DARKGRAY○" tone=$CC_DARKGRAY
        else glyph="$color●" tone=""; fi
        printf -v e '%s %s%-8s%s %s%-46s%s  %s%s%s' "$glyph" \
            "$color" "$group" "$CC_RESET" \
            "$tone" "$cmd" "$CC_RESET" \
            "$CC_GRAY" "${desc/#-/}" "$CC_RESET"
        _rows+=("$e"$'\t'"$cmd"$'\t'"$desc"$'\t'"$group"$'\t'"$where")
    done
}

# _cc_recall FILE [any] [KEY] - the value saved for KEY ($PWD) in FILE; with "any", fall back to the newest one.
_cc_recall() {
    awk -F'\t' -v d="${3-$PWD}" -v any="${2-}" '$1 == d {v = $2; hit = 1} {newest = $2}
        END {print hit ? v : (any ? newest : "")}' "$1" 2>/dev/null
}

# _cc_remember FILE VALUE [KEY] - save VALUE for KEY ($PWD) in FILE, as its newest line.
_cc_remember() {
    mkdir -p "${1%/*}"
    { awk -F'\t' -v d="${3-$PWD}" '$1 != d' "$1" 2>/dev/null; printf '%s\t%s\n' "${3-$PWD}" "$2"; } > "$1.tmp" &&
        mv "$1.tmp" "$1"
}

# _cc_compact COMMAND [N] - print the auto-compact size (thousands of tokens) saved for COMMAND, or save N;
# an empty N goes back to the CLI's own default.
_cc_compact() {
    local state=${XDG_STATE_HOME:-$HOME/.local/state}/aiplugs/cc-compact
    if (($# > 1)); then _cc_remember "$state" "$2" "$1"
    else _cc_recall "$state" "" "$1"; fi
}

# _cc_plugins_footer - the key hints of _cc_plugins' menu; ctrl-t only where aiplugs can set the size.
_cc_plugins_footer() {
    local k compact=""
    k=$(_cc_compact "$CC_CMD")
    # shellcheck disable=SC2086  # CC_CMD is a command line
    aiplugs -n -k 100 -- $CC_CMD &>/dev/null && compact="ctrl-t compact ${k:-default}${k:+k} · "
    printf '%s\n' "tab toggle · ctrl-a all · ${compact}enter launch · esc back"
}

# _cc_plugins_key KEY [PLUGIN] - the fzf actions KEY triggers in _cc_plugins' menu.
# ctrl-t turns the search line into the auto-compact input; the prompt tells which of the two is showing.
_cc_plugins_key() {
    local ask='compact at K tokens ❯ ' mode=menu err
    [[ $FZF_PROMPT == "$ask" ]] && mode=input
    case $1:$mode in
        change:menu) [[ -n $FZF_QUERY ]] && echo first ;;
        enter:menu) [[ -z ${2-} ]] && echo clear-selection+accept || echo accept ;;
        esc:menu) echo abort ;;
        ctrl-a:menu) echo toggle-all ;;
        ctrl-a:input) echo beginning-of-line ;;
        ctrl-t:menu)
            [[ $(_cc_plugins_footer) == *ctrl-t* ]] &&
                echo "disable-search+clear-query+change-prompt($ask)+change-footer:250 = 250k · empty = default · enter save · esc cancel"
            ;;
        enter:input|esc:input)
            if [[ $1 == enter ]]; then
                # shellcheck disable=SC2086  # CC_CMD is a command line
                if [[ -n $FZF_QUERY ]] && ! err=$(aiplugs -n -k "$FZF_QUERY" -- $CC_CMD 2>&1 >/dev/null); then
                    echo "change-footer:✗ ${err#aiplugs: }"
                    return
                fi
                _cc_compact "$CC_CMD" "${FZF_QUERY%[kK]}"
            fi
            # track-current: the list grows back to full, stay on the same plugin.
            echo "track-current+change-prompt(❯ )+clear-query+enable-search+refresh-preview+change-footer:$(_cc_plugins_footer)"
            ;;
    esac
}

# _cc_is_basalt COMMAND - succeeds if COMMAND runs one of the *-basalt wrappers.
_cc_is_basalt() {
    local -a w
    local i=0
    read -r -a w <<< "${1-}"
    while [[ ${w[i]-} =~ ^[A-Za-z_][A-Za-z0-9_]*= ]]; do ((++i)); done
    [[ -n ${w[i]-} && ${w[i]##*/} == *-basalt ]]
}

# _cc_plug_state COMMAND - separate last-plugin history for *-basalt vs frontier CLIs.
_cc_plug_state() {
    local dir=${XDG_STATE_HOME:-$HOME/.local/state}/aiplugs
    if _cc_is_basalt "${1-}"; then printf '%s\n' "$dir/cc-last-basalt"
    else printf '%s\n' "$dir/cc-last"; fi
}

# _cc_plug_last COMMAND - last plugins picked for COMMAND in $PWD (or basalt's default if never set here).
_cc_plug_last() {
    local state
    state=$(_cc_plug_state "${1-}")
    if _cc_is_basalt "${1-}"; then
        if awk -F'\t' -v d="$PWD" '$1 == d { hit = 1 } END { exit !hit }' "$state" 2>/dev/null; then
            _cc_recall "$state"
        else
            printf '%s\n' "${BASALT_AIPLUGS-vision-review}"
        fi
    else
        _cc_recall "$state"
    fi
}

# _cc_plugins COMMAND - menu of aiplugs plugins for COMMAND; prints the picks comma-separated.
# Starts on the plugin last picked in this directory (or vision-review for *-basalt); nothing is pre-checked.
# Enter launches the checked rows, or the row under the cursor if none are; on "none" it launches none.
# ctrl-t sets the auto-compact size for COMMAND, kept for its next launches. Fails on esc.
_cc_plugins() {
    local state last name def out jump="" i=1
    local -a rows=()
    state=$(_cc_plug_state "$1")
    printf -v out '%s%-22s%s %s%s%s' "$CC_DARKGRAY" none "$CC_RESET" "$CC_GRAY" 'launch without MCP servers' "$CC_RESET"
    rows+=("$out"$'\t\t''launch without MCP servers')
    last=$(_cc_plug_last "$1")
    while IFS=$'\t' read -r name def; do
        ((++i))
        printf -v out '%s%-22s%s %s%s%s' "$CC_GREEN" "$name" "$CC_RESET" "$CC_GRAY" "$def" "$CC_RESET"
        rows+=("$out"$'\t'"$name"$'\t'"$def")
        [[ -z $jump && ,$last, == *,"$name",* ]] && jump="load:pos($i)"
    done < <(aiplugs list)

    # shellcheck disable=SC2016  # expanded by fzf's shell
    out=$(export CC_CMD=$1; export -f _cc_recall _cc_remember _cc_compact _cc_plugins_footer _cc_plugins_key
        printf '%s\n' "${rows[@]}" | _cc_fzf --multi \
        --list-label=' mcp plugins ' --input-label=" $1 " --preview-label=' enter runs ' \
        --footer="$(_cc_plugins_footer)" \
        ${jump:+--bind "$jump"} \
        --bind 'ctrl-a:transform:_cc_plugins_key ctrl-a' \
        --bind 'enter:transform:_cc_plugins_key enter {2}' \
        --bind 'esc:transform:_cc_plugins_key esc' \
        --bind 'ctrl-t:transform:_cc_plugins_key ctrl-t' \
        --bind 'change:transform:_cc_plugins_key change' \
        --preview 'if [[ -n {2} ]]; then printf "${CC_BOLD}${CC_GREEN}◆ %s${CC_RESET}\n${CC_GRAY}%s${CC_RESET}\n\n" {2} {3}
                   else printf "${CC_GRAY}launch without MCP servers${CC_RESET}\n\n"; fi
                   a=(); for p in {+2}; do [[ -n $p ]] && a+=(-p "$p"); done
                   k=$(_cc_compact "$CC_CMD")
                   aiplugs -n ${k:+-k "$k"} "${a[@]}" -- $CC_CMD | sed "s/\x27 \x27/\x27\n  \x27/g"') || return 1
    out=$(cut -f2 <<< "$out" | grep -v '^$' | paste -sd, -)
    _cc_remember "$state" "$out"
    printf '%s\n' "$out"
}

# cc - pick an AI CLI, then the MCP plugins (aiplugs) to switch on for it.
#   cc [ARGS...]        ARGS go to the chosen CLI
#   AIPLUGS=a,b cc      skip the plugin menu and use these
# The auto-compact size saved with ctrl-t in the plugin menu applies either way.
# Entries are "command  # description".
cc() { # Claude code
    local -a kilocli occli claudecli picli deepseek llamama locallm industry funny rows launch alias_words
    # TODO: Should definitely add installation methods for when missing
    kilocli=(
        "kilo  # Kilo Code CLI"
        "kilo serve --port 11634 --print-logs  # Kilo Code headless server on :11634"
    )
    deepseek=(
        "dsh --profile tui  # DeepSeek dsh, terminal UI"
        "dsh web  # DeepSeek dsh, web UI"
    )
    occli=(
        "opencode  # OpenCode, full TUI"
        "opencode --omo  # OpenCode with oh-my-openagent"
        "opencode web --mdns  # OpenCode web UI, advertised over mDNS"
        "opencode mini  # OpenCode minimal interface"
        "opencode mini --continue  # OpenCode mini, resume the last session"
        "opencode-mini-interceptor  # OpenCode mini, /upgrade swaps to the full TUI"
        "opencode-mini-interceptor --continue  # same, resume the last session"
        "ocm -u  # OpenCode mini, reopens in the full TUI on exit"
        "ocm -u --continue  # same, resume the last session"
        "opencode-basalt  # OpenCode on PCRES08 Basalt qwen4-coding (auto-proxy :8081)"
        "opencode-basalt mini  # OpenCode mini on PCRES08 Basalt qwen4-coding"
    )
    claudecli=(
        "clother-basalt --yolo  # Claude Code on PCRES08 Basalt qwen4-coding (auto-proxy :8081)"
        "clother-minimax --yolo --model MiniMax-3.0  # Claude Code on MiniMax 3.0"
        "clother-zai --yolo  # Claude Code on Z.ai GLM"
        "clother-native --yolo  # Claude Code, Anthropic account"
        "clother-ollama --yolo  # Claude Code on local Ollama models"
        "HTTPS_PROXY=http://127.0.0.1:8080 NODE_EXTRA_CA_CERTS=~/.mitmproxy/mitmproxy-ca-cert.pem clother-native --yolo  # Claude Code through mitmproxy on :8080"
    )
    picli=(
        "pi-basalt  # pi on PCRES08 Basalt qwen4-coding (auto-proxy :8081)"
        "pi-basalt --thinking low  # pi on PCRES08 Basalt qwen4-coding, fast thinking"
        "pi-basalt --continue  # pi on PCRES08 Basalt qwen4-coding, resume last session"
        "pi  # pi coding agent (default config)"
    )
    local l m
    while IFS= read -r l; do
        m=${l#* -hf } m=${m%% *}
        llamama+=("$l  # llama.cpp ${l%% *} · ${m#*/}")
    done < <(
        lcli ggml-org/gemma-3-1b-it-GGUF 16384
        lcli ggml-org/gemma-4-E2B-it-GGUF 4096
        lcli unsloth/Qwen3.5-0.8B-GGUF 16384
    )
    locallm=("ollama  # Ollama" "lms  # LM Studio CLI" "lm-studio  # LM Studio app" "${llamama[@]}")
    industry=(
        "kimi  # Moonshot Kimi CLI"
        "GEMINI_TOKEN_TTL_MIN=1440 gemini  # Gemini CLI wrapper"
        "codex --yolo  # OpenAI Codex, no approval prompts"
        "codex-basalt --yolo --enable code_mode --enable code_mode_only  # OpenAI Codex on PCRES08 Basalt qwen4-coding (auto-proxy :8081)"
        "copilot  # GitHub Copilot CLI"
        "agy --dangerously-skip-permissions  # Google Antigravity, no permission prompts"
    )
    funny=(
        "aider  # Aider pair programming" "droid  # Factory Droid"
        "cline  # Cline CLI" "aichat  # aichat all-in-one LLM CLI"
        "deepseek-tui  # DeepSeek TUI" "kiro-cli  # Kiro CLI"
    )

    _cc_rows rows industry "$CC_SKY" "${industry[@]}"
    _cc_rows rows claude "$CC_SALMON" "${claudecli[@]}"
    _cc_rows rows opencode "$CC_TEAL" "${occli[@]}"
    _cc_rows rows pi "$CC_ORANGE" "${picli[@]}"
    _cc_rows rows kilo "$CC_PURPLE" "${kilocli[@]}"
    _cc_rows rows deepseek "$CC_BLUE" "${deepseek[@]}"
    _cc_rows rows local "$CC_GREEN" "${locallm[@]}"
    _cc_rows rows extras "$CC_PINK" "${funny[@]}"

    # shellcheck disable=SC2016  # expanded by fzf's preview shell
    local preview='label="${CC_GRAY}%-10s${CC_RESET}"
        printf "${CC_BOLD}%s${CC_RESET}\n${CC_GRAY}%s${CC_RESET}\n\n" {2} {3}
        printf "$label%s\n" group {4}
        if [[ {5} == missing ]]; then printf "$label${CC_RED}✗ not installed${CC_RESET}\n" binary
        else printf "$label%s\n" binary {5}; fi
        if f=$(aiplugs flavor {2}); then
            printf "$label${CC_GREEN}◆ yes, via aiplugs (%s)${CC_RESET}\n" plugins "$f"
            last=$(_cc_plug_last {2})
            printf "$label%s\n" "last here" "${last:-none}"
            printf "\n${CC_GRAY}available${CC_RESET}\n"; aiplugs list | cut -f1 | sed "s/^/  ${CC_GREEN}◆${CC_RESET} /"
        else printf "$label${CC_DARKGRAY}no MCP plugin support${CC_RESET}\n" plugins; fi'

    # Start on the agent last launched here, else the newest launched anywhere.
    local agent_state=${XDG_STATE_HOME:-$HOME/.local/state}/aiplugs/cc-agent last_agent i
    local -a jump=()
    last_agent=$(_cc_recall "$agent_state" any)
    for i in "${!rows[@]}"; do
        [[ -n $last_agent && ${rows[i]#*$'\t'} == "$last_agent"$'\t'* ]] && { jump=(--bind "load:pos($((i + 1)))"); break; }
    done

    local row cmd desc group where plugs="" notice="" compact
    while :; do
        row=$(export -f _cc_is_basalt _cc_plug_state _cc_plug_last _cc_recall
            printf '%s\n' "${rows[@]}" | _cc_fzf "${jump[@]}" \
            --list-label=' agents ' --input-label=' cc ' --preview-label=' details ' \
            ${notice:+--header "$notice"} \
            --footer='enter launch · esc quit    ● installed  ○ missing' \
            --preview "$preview") || return 0
        IFS=$'\t' read -r _ cmd desc group where <<< "$row"
        if [[ $where == missing ]]; then
            notice="✗ ${cmd%% *} is not installed"
            continue
        fi
        plugs=""
        if aiplugs flavor "$cmd" >/dev/null; then
            if [[ -n ${AIPLUGS+x} ]]; then plugs=$AIPLUGS
            else plugs=$(_cc_plugins "$cmd") || { notice=""; continue; }
            fi
        fi
        break
    done
    _cc_remember "$agent_state" "$cmd"
    compact=$(_cc_compact "$cmd")

    read -r -a launch <<< "$cmd"
    if [[ -n ${BASH_ALIASES[${launch[0]}]-} ]]; then
        read -r -a alias_words <<< "${BASH_ALIASES[${launch[0]}]}"
        launch=("${alias_words[@]}" "${launch[@]:1}")
    fi

    printf '%s▶%s %s' "$CC_BOLD$CC_ORANGE" "$CC_RESET" "$cmd"
    [[ -n $plugs ]] && printf '  %s◆ %s%s' "$CC_GREEN" "$plugs" "$CC_RESET"
    [[ -n $compact ]] && printf '  %scompact %sk%s' "$CC_SKY" "$compact" "$CC_RESET"
    (($#)) && printf '  %s%s%s' "$CC_GRAY" "$*" "$CC_RESET"
    printf '\n'
    if [[ $(type -t "${launch[0]}") == function ]]; then
        "${launch[@]}" "$@"
    else
        AIPLUGS="" aiplugs ${plugs:+-p "$plugs"} ${compact:+-k "$compact"} -- "${launch[@]}" "$@"
    fi
}

ccr() (
	_cc_fzf() {
		awk -F '\t' -v agent="$last_agent" '
		NR == 1 || $2 == agent { row = $0; where = $5 }
	END {
		if (!NR || where == "missing") exit 1
			print row
		}'
	}

	local last_cmd
	last_cmd=$(_cc_recall "${XDG_STATE_HOME:-$HOME/.local/state}/aiplugs/cc-agent" any)
	AIPLUGS=$(_cc_plug_last "$last_cmd") cc "$@"
)

# opencode() {
#     local cfg plg tmp plugins
#     cfg="$HOME/.config/opencode/opencode.json"
#     plg="$HOME/.config/opencode/plugins.json"
#     tmp="/tmp/oc.json"
#
#     if [[ ! -f "$plg" ]]; then
# 	jq -c .plugin "$cfg" > "$plg"
#     fi
#
#     plugins=$(cat "$plg")
#
#     if [[ "$*" == *"--omo"* ]]; then
# 	jq ".plugin = $plugins" "$cfg" > $tmp && cp $tmp "$cfg"
# 	command opencode "${@/--omo/}"
#     else
# 	jq ".plugin = ${plugins/oh-my-openagent@latest/}" "$cfg" > $tmp && cp $tmp "$cfg"
# 	command opencode "$@"
#     fi
# }

# ------------------- Interpreters & Editors  -------------------

docker-clean-dangling() {
    docker system prune -a
    docker volume prune -a
    docker network prune -a
    docker image prune -a
}

docker-clean() {
    # Remove all containers and volumes
    # docker rm -vf $(docker ps -aq)
    # Delete all images
    # docker rmi -f $(docker images -aq)

    docker-clean-dangling

    echo "All cleaned up!"
}

dockersize() {
    docker manifest inspect -v "$1" | jq -c 'if type == "array" then .[] else . end | select(.Descriptor.platform.architecture != "unknown")' |  jq -r '[ ( .Descriptor.platform | [ .os, .architecture, .variant, ."os.version" ] | del(..|nulls) | join("/") ), ( [ ( .OCIManifest // .SchemaV2Manifest ).layers[].size ] | add ) ] | join(" ")' | numfmt --to iec --format '%.2f' --field 2 | sort | column -t ;
}

alias py='python'
alias ipy='uvx ipython -i'

alias vi='nvim'
alias vim='nvim'

# ------------------- Tmux -------------------

alias tmuxls='tmux ls'
alias tmuxa='tmux attach -t'
alias tmuxnew='tmux new -s'
alias tmuxvs='tmux \; split-window -v'
alias tmuxhs='tmux \; split-window -h'
alias tmuxhs='tmux \; split-window -h'
alias tmuxpopup='tmux display-popup'

tmuxkill() { tmux kill-session -t "$(tmux display-message -p '#S')"; }
alias tmuxkillall='tmux kill-server'

tmuxmail() {
    local session_name sleeptime mailto mailsuccess mailerror pane new_pane mailtext
    session_name=$1
    sleeptime=$2
    mailto=$3
    mailsuccess=$4
    mailerror=$5

    if [ $# -lt 5 ]; then
        echo -e "\nUsage: $0 [session_name] [sleeptime] [mailto] [mailtext]\n"
        return
    fi

    pane=$(tmux capture-pane -pt "$session_name" -S -10)
    while true; do
        clear
        echo "Sleeping for $sleeptime seconds, no ocurrences at $(date)..."
        sleep $sleeptime
        new_pane=$(tmux capture-pane -pt "$session_name" -S -10)
        [ "$new_pane" == "$pane" ] && break
        pane=$new_pane
    done
    echo "Sending mail..."
    [ "$(echo "$pane" | grep -i -c 'error')" -eq 0 ] && mailtext="$mailsuccess" || mailtext="$mailerror"
    sendmail --target="$mailto" --text="$mailtext"
}

tmuxwatch() {
    local sleeptime mailto session_name session
    sleeptime=$1
    mailto=$2

    if [ $# -lt 2 ]; then
        echo -e "\nUsage: tmuxwatch [sleeptime] [mailto]\n"
        return
    fi

    [ $TMUX ] && session_name=$(tmux display-message -p '#S')
    for session in $(tmux ls -F "#S"); do
        [ "$session_name" ] && [ "$session" == "$session_name" ] && continue
        tmuxmail "$session" "$sleeptime" "$mailto" "$session stopped!" "$session failed!" &
    done
}

tmuxuptime() {
    local session_name created now uptime
    if [ -z "$1" ]; then
        session_name=$(tmux display-message -p '#S')
        if [ -z "$session_name" ]; then
            echo "No session name provided!"
            return
        fi
    else
        session_name=$1
    fi

    created=$(tmux list-sessions -F "#{session_name} #{session_created}" | grep $session_name | awk '{print $2}')
    now=$(date +%s)
    uptime=$(($now - $created))
    echo "Session uptime: $(date -d@$uptime -u +%H:%M:%S)"
}

tmux-send-cmd() {
    local win_title cmd
    win_title="$1"
    cmd="$2"

    if [ -z "$win_title" ]; then
        echo "No window title provided!"
        return
    fi

    if [ -z "$cmd" ]; then
        echo "No command provided!"
        return
    fi

    tmux new-window -n "$win_title" -d && tmux send-keys -t "$win_title" "$cmd" Enter
}

send() { tmux-send-cmd "$@" "$0 $*"; }

# tmuxcap [-p] [capture-pane flags]  e.g. tmuxcap -S -   (full scrollback)
# Print every pane of this session except the one you're in, each under a banner.
# Runs of 2+ blank lines inside a pane collapse to a ┄ line.
# On a terminal the banner is a colored bar; into a file or pipe it is plain
# text framed by ═ rules, so  tmuxcap > panes.txt  stays readable anywhere.
#   -p  pick per pane, like git add -p: an fzf menu with a live preview.
#       ↑↓ choose view (screen as it is now) / head / tail, type N for head/tail
#       (of the whole scrollback), Enter keeps it, Esc skips the pane.
tmuxcap() {
	# width=${COLUMNS:$(tput cols || 80)}
    local pick="" p title width=125 rule
    [ "$1" = -p ] && { pick=1; shift; }

    # Per pane: view = the screen now, hist = whole scrollback minus trailing blanks
    local d m n out
    d=$(mktemp -d)
    local slice='case $m in
        view) cat "$d/view" ;;
        head) head -n "$n" "$d/hist" ;;
        tail) tail -n "$n" "$d/hist" ;;
    esac'

    for p in $(tmux list-panes -s -F '#{pane_id}' | grep -vx "$TMUX_PANE"); do
        title=$(tmux display -p -t "$p" ' #{window_index}.#{pane_index}  #{window_name} · #{pane_current_command} · #{pane_current_path} ')
        title=${title//$HOME/\~}
        tmux capture-pane -p -J -t "$p" "$@" > "$d/view"
        tmux capture-pane -p -J -S - -t "$p" | awk '{l[NR] = $0} NF {last = NR} END {for (i = 1; i <= last; i++) print l[i]}' > "$d/hist"

        m=view n=20
        if [ "$pick" ]; then
            # --disabled: typing sets N instead of filtering; Esc → skip this pane
            out=$(printf 'view\nhead\ntail\n' | fzf --disabled --print-query --query 20 --layout reverse \
                --prompt 'N lines: ' --header "$title" --header-first \
                --footer '↑↓ view/head/tail · type N · Enter keep · Esc skip' \
                --preview-window 'up,80%' \
                --preview "m={}; n={q}; n=\${n//[^0-9]/}; n=\${n:-20}; d='$d'; $slice") || continue
            n=$(head -1 <<< "$out"); n=${n//[^0-9]/}; n=${n:-20}
            m=$(tail -1 <<< "$out")
        fi

        if [ -t 1 ]; then   # black on cyan, padded to full width (${#} counts chars, not bytes)
            printf '\n\e[1;30;46m%s%*s\e[0m\n' "$title" $((width - ${#title})) ""
        else
            rule=$(printf '═%.0s' $(seq "$width"))
            printf '\n%s\n%s\n%s\n' "$rule" "$title" "$rule"
        fi

        eval "$slice" | awk '
            NF { if (blank >= 2) print "  ┄┄┄┄┄┄┄┄"; else for (; blank; blank--) print ""
                 blank = 0; print; next }
            { blank++ }'
    done
    command rm -rf "$d"   # bypass the rm() → rip wrapper
}

# ------------------- Project Management -------------------

PR_DIRS=(~/Documents/Projects/ ~/.dotfiles)

cdpc() { project-sessions "$@"; }

export -f cdpc

cdp() {
    local cmd opt session_path session_name
    local OPTIND OPTARG
    cmd="tree -L 1"
    while getopts ":c:" opt; do
        case $opt in
            c)
                cmd=$OPTARG
                shift 2
                ;;
            *)
                echo "Invalid option: -$OPTARG" >&2
                return
        esac
    done

    # foreach ignoredir -name $ignoredir -o
    session_path=$(find ${PR_DIRS[@]} -maxdepth 2 \( -name '.git' \) -prune -o -type d -ipath "*$**" | fzf --query="$*" --prompt="Project: " --border)
    [ ! "$session_path" ] && return
    session_name=$(basename "$session_path" | tr -d '.' )

    if ! tmux has-session -t "$session_name" 2> /dev/null; then
        tmux new-session -d -s "$session_name" -c "$session_path"
        tmux send-keys -t "$session_name" "$cmd" ENTER
    fi

    if [ -z $TMUX ]; then
        tmux a -t "$session_name"
    else
        tmux switch-client -t "$session_name"
    fi
}

# develop new project
declare -A inits=(
    ["Rust"]="cargo init"
    ["Javascript"]="bun init"
    ["Java"]="gradle init"
    ["C"]="cinit"
)

devproj() {
    local lang proj_name cmd start_file tmpfile message
    local select_branch echo_redirect start_branch
    lang=$(find "${PR_DIRS[@]}" -maxdepth 1 -type d -ipath "*$**" -exec basename {} \; | sed s/Projects// | fzf)
    [ ! "$lang" ] && return

    echo "Language: $lang"
    read -r -p "Project Name (github works 2): " proj_name
    [ ! "$proj_name" ] && return

    cmd="${inits[$lang]}"
    read -r -p "Initialize ($cmd y/n): " start_file

    if [[ "$start_file" =~ ^[yY][eE]?[sS]?$ ]]; then
        tmpfile=$(mktemp)
        echo -e "#!/bin/bash\n\n$cmd\n\nrip start" > $tmpfile
        nvim $tmpfile && start_file=$(cat $tmpfile) || start_file=""
    fi

    command cd $(find "${PR_DIRS[@]}" -maxdepth 1 -type d -name "*$lang*" -print -quit)

    message="\n--- Don't forget to add a .gitignore file with gh-gitignore! ---\n"
    cmd="clear && giti && . start 2>/dev/null && tree -L 1 && echo -e \"\n$message\""

    if [[ "$proj_name" == *"https://github.com"* ]]; then
        proj_name="$(echo "$proj_name" | cut -d'/' -f4)/$(echo "$proj_name" | cut -d'/' -f5)"
    fi

    if [[ "$proj_name" == *"/"* ]]; then
        gh repo clone "$proj_name" -- --bare
        proj_name=$(echo "$proj_name" | cut -d'/' -f 2)

        select_branch="branch=\$(gitb -a | awk '{print \$2 ? \$2 : \$1}'| fzf)"
        echo_redirect="echo \"command cd \$branch && start || nvim .\" >> start"
        start_branch="command cd \$branch && start 2> /dev/null"

        cmd="$select_branch; gitw add \$branch && $echo_redirect && $start_branch; tree -L 1"
        mv "$proj_name.git" "$proj_name"
    fi

    mkdir -p "$proj_name" && command cd "$proj_name"; ls

    [ "$start_file" ] && echo "$start_file" > start
    cdp -c "$cmd" "$proj_name"
}

# ------------------- Pen Testing -------------------

alias jwt_tool='docker run -it --network "host" --rm -v "${PWD}:/tmp" -v "${HOME}/.jwt_tool:/root/.jwt_tool" ticarpi/jwt_tool'
gitleaks() {
	local command
	command=${1:-help}
	shift
	docker run -v ${HOSTFOLDER:-.}:/path zricethezav/gitleaks:latest "$command" /path "$@"
}

# ------------------- Startup -------------------

bind '"\e\e[C": forward-word' # Jump words with ctrl
bind '"\e\e[D": backward-word' # Backward

bind '"\C-f":"\C-acdpc \n"'
bind '"\C-t":"\C-atmux-sessions \n"'
bind '"\C-h":"\C-acheat \n"'
bind '"\C-r":"\C-ah \n"'
bind '"\eq":"\C-aqalc \n"' # alt + q

shopt -s autocd

blesh() {
	local saved_line=$READLINE_LINE
    local saved_point=$READLINE_POINT

	bind -r '"\t"'

	[ -f ~/.local/share/blesh/ble.sh ] && source ~/.local/share/blesh/ble.sh --noattach

    if [[ ${BLE_VERSION-} ]]; then
		BLE_ATTACH_OPTS="no-clear,no-check-update" ble-attach && ble-bind -f 'C-i' 'complete'

		if [[ $saved_line ]]; then
            ble/widget/insert-string "$saved_line"
            READLINE_POINT=$saved_point
        fi

        ble/widget/complete
    fi
}

if [ "$HOME" == "$PWD" ]; then
    nf
	whalechan start
else
	echo && la && echo
	fortune ~/.local/share/fortune/quotes && echo
	bind -x '"\t": blesh'
fi

# ------------------ Forced to use this ------------------

alias cd='z'

# find() {
#     echo "Use fdfind instead!"
# }

rm() {
    echo "Use rip instead!"
}

# ------------------ Setting APT to be NALA ------------------

if hash nala 2> /dev/null; then
    apt() { sudo nala "$@"; }
    sudo() {
        if [ "$1" = "apt" ]; then
            shift
            command sudo nala "$@"
        else
            command sudo "$@"
        fi
    }
fi

# ------------------ Finish My Handling ------------------

#THIS MUST BE AT THE END OF THE FILE FOR SDKMAN TO WORK!!!
export SDKMAN_DIR="$HOME/.sdkman"
[[ -s "$HOME/.sdkman/bin/sdkman-init.sh" ]] && source "$HOME/.sdkman/bin/sdkman-init.sh"

# opencode
export PATH=$HOME/.opencode/bin:$PATH

# Custom
# Its helper and Chrome otherwise stay up until `agent-browser close`
export AGENT_BROWSER_IDLE_TIMEOUT_MS=1800000   # 30 minutes

# agy compacts a conversation once it reaches this many tokens.
export AGY_CLI_AUTO_COMPACT_OVERRIDE=280K

export DOINGO_PATH="$HOME/Documents/Projects/MarkdownProjects/ANX/doing"

[ -f ~/.fzf.bash ] && source ~/.fzf.bash

# Added by LM Studio CLI (lms)
export PATH="$PATH:/home/rontero/.lmstudio/bin"
# End of LM Studio CLI section


export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && \. "$NVM_DIR/nvm.sh"  # This loads nvm
[ -s "$NVM_DIR/bash_completion" ] && \. "$NVM_DIR/bash_completion"  # This loads nvm bash_completion

# OpenClaw Completion
source "/home/rontero/.openclaw/completions/openclaw.bash"

# Added by mq-task installer
export PATH="$PATH:/home/rontero/.local/bin"

# Added by mq-conv installer
export PATH="$PATH:/home/rontero/.mq/bin"
export PATH="/usr/share/dotnet:$PATH"


# The next line updates PATH for the Google Cloud SDK.
if [ -f '/home/rontero/Documents/Program-Files/google-cloud-sdk/path.bash.inc' ]; then . '/home/rontero/Documents/Program-Files/google-cloud-sdk/path.bash.inc'; fi

# The next line enables shell command completion for gcloud.
if [ -f '/home/rontero/Documents/Program-Files/google-cloud-sdk/completion.bash.inc' ]; then . '/home/rontero/Documents/Program-Files/google-cloud-sdk/completion.bash.inc'; fi


# Added by Antigravity CLI installer
export PATH="/home/rontero/.local/bin:$PATH"
