import { Plugin } from "@opencode/plugin"
import os from "os"
import path from "path"

const home = os.homedir()
// The shared speaker (HarnessTools/notify/speak): popup, tone, Piper speech and
// captions. Claude Code's Stop hook uses the same command with its own voice.
const SPEAK = path.join(home, ".local/bin/speak")
const VOICE = path.join(home, ".opencode/plugins/en_US-amy-medium.onnx")
// Amy has always played a little fast and high: 22050 Hz audio played at 24000,
// then sped up 1.25x.
const VOICE_FLAGS = ["--tempo", "1.25", "--rate", "24000"]

type SoundCategory = "finished" | "error" | "attention"

// OpenCode 2 finishes a turn with `session.execution.*`. Other builds emit
// `session.idle` or a `session.status` of `idle`. Listen to all of them and
// de-duplicate per message so one turn only speaks once.
const TERMINAL_EVENTS: readonly string[] = [
	"session.execution.succeeded",
	"session.execution.failed",
	"session.execution.interrupted",
	"session.idle",
	"session.status",
]

// Sessions whose last reply is being looked up, so a burst of events for the
// same session only speaks once.
const running = new Set<string>()
// Assistant message already spoken, per session.
const spoken = new Map<string, string>()

function categoryFor(eventType: string): SoundCategory {
	if (eventType === "session.execution.failed") return "error"
	if (eventType === "session.execution.interrupted") return "attention"
	return "finished"
}

function textOf(message: any): string {
	const parts: any[] = message?.content ?? message?.parts ?? []
	return parts
		.filter((part) => part?.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("")
}

// "project - session title", or only the project folder while OpenCode still has
// its placeholder title ("New session - <date>").
function titleOf(session: any): string {
	const project = path.basename(session.location?.directory ?? session.directory ?? "")
	const title = /^New session - \d{4}-/.test(session.title ?? "") ? "" : session.title
	return [project, title].filter(Boolean).join(" - ")
}

async function announce(ctx: any, sessionID: string, category: SoundCategory): Promise<void> {
	if (running.has(sessionID)) return
	running.add(sessionID)
	try {
		const session = await ctx.session.get({ sessionID })
		// Ignore subagents
		if (!session || session.parentID) return

		const messages = await ctx.session.context({ sessionID })
		// V2 appends a turn marker (an `idle` message with an outcome) as the newest
		// entry, so speak the most recent message that actually carries text.
		const last = [...(messages ?? [])].reverse().find((message: any) => textOf(message).trim().length > 0)
		if (!last?.id) return
		if (spoken.get(sessionID) === last.id) return
		spoken.set(sessionID, last.id)

		// OpenCode loads one plugin instance per location and every instance sees
		// the same events; `--id` makes speak announce each message only once.
		const proc = Bun.spawn(
			[SPEAK, "--voice", VOICE, ...VOICE_FLAGS, `--category=${category}`, "--theme=opencode", "--brief", `--title=${titleOf(session)}`, `--id=opencode-${last.id}`],
			{
				stdin: new TextEncoder().encode(textOf(last)),
				stdout: "ignore",
				stderr: "ignore",
				// Its own process group, so quitting OpenCode doesn't silence it.
				detached: true,
				env: { ...process.env, PATH: `${home}/.bun/bin:${home}/.local/bin:${process.env.PATH ?? ""}` },
			},
		)
		// Don't wait for it: it may be queued behind other announcements, and this
		// session's next reply would be skipped meanwhile.
		proc.unref()
	} finally {
		running.delete(sessionID)
	}
}

export default Plugin.define({
	id: "notification",
	async setup(ctx) {
		const controller = new AbortController()

		void (async () => {
			try {
				for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
					if (!TERMINAL_EVENTS.includes(event.type)) continue
					const data = (event as any).data ?? {}
					if (event.type === "session.status" && data.status?.type !== "idle") continue
					if (!data.sessionID) continue
					// Don't await: it must not block the event stream for other sessions.
					void announce(ctx, data.sessionID, categoryFor(event.type)).catch((error) => {
						console.error("[notification]", error)
					})
				}
			} catch (error) {
				if (!controller.signal.aborted) console.error("[notification] subscription failed", error)
			}
		})()

		return () => controller.abort()
	},
})
