#!/usr/bin/env bash
set -e

usage() {
    cat <<'HELP'
Usage: record [--low] [--mic] [--audio]
       record [--low] [--silent | --quiet]

By default, record captures video only. Use --mic for the microphone,
--audio for computer playback, or both to mix them into one track.
--low uses FFmpeg's default video encoder settings at the same 1080p and 30 fps.
The MP4 is saved in the current directory.
HELP
}

mic=false
computer_audio=false
silent=false
video_options=(-c:v libx264 -preset veryfast)

for arg in "$@"; do
    case $arg in
        --mic)            mic=true ;;
        --audio)          computer_audio=true ;;
        --silent|--quiet) silent=true ;;
        --low)            video_options=() ;; # Keep the original FFmpeg defaults.
        -h|--help)        usage; exit 0 ;;
        *)                usage >&2; exit 2 ;;
    esac
done

if $silent && { $mic || $computer_audio; }; then
    echo 'Choose --silent or an audio source.' >&2
    exit 2
fi

inputs=(-f x11grab -video_size 1920x1080 -framerate 30 -i :1)
if $mic; then
    inputs+=(-thread_queue_size 512 -f pulse -i default)
fi
if $computer_audio; then
    sink=$(pactl get-default-sink)
    inputs+=(-thread_queue_size 512 -f pulse -i "${sink}.monitor")
fi

audio_options=(-an)
if $mic && $computer_audio; then
    audio_options=(-filter_complex '[1:a][2:a]amix=inputs=2[audio]' -map '[audio]' -c:a aac)
elif $mic || $computer_audio; then
    audio_options=(-map 1:a -c:a aac)
fi

root=$(git rev-parse --show-toplevel 2>/dev/null) || root=$PWD
name=${root##*/}
name=${name#.}
stamp=$(date +%Y-%m-%d_%H-%M-%S)
output=$(mktemp -- "./${name:-root}-${stamp}-XXXXXX.mp4")
trap 'if [[ ! -s $output ]]; then rm -f -- "$output"; fi' EXIT

printf 'Recording to %s\n' "$output" >&2
ffmpeg -y "${inputs[@]}" -map 0:v "${video_options[@]}" "${audio_options[@]}" "$output"
