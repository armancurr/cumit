#!/usr/bin/env bun
import { $ } from "bun"
import { homedir } from "node:os"
import { join } from "node:path"
import { mkdir } from "node:fs/promises"
import { createOpencode } from "@opencode-ai/sdk"

const c = {
  dim: (s: string) => `\x1b[2m${s}\x1b[22m`,
  green: (s: string) => `\x1b[32m${s}\x1b[39m`,
  red: (s: string) => `\x1b[31m${s}\x1b[39m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[39m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[22m`,
}
const err = process.stderr
const write = (s: string) => err.write(s)
const clearLine = () => write("\r\x1b[2K")
const showCursor = () => err.isTTY && write("\x1b[?25h")
const hideCursor = () => err.isTTY && write("\x1b[?25l")

const ATTEMPT_MS = 30_000 // per model; free models often stall
const MAX_ATTEMPTS = 3 // saved model + 2 fallbacks
const MAX_DIFF = 16_000
const CONFIG_PATH = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "cumit", "config.json")

const SYSTEM = `You write git commit messages from staged diffs.
Reply with exactly ONE line: a Conventional Commits subject, "type(scope): summary".
- type: feat, fix, refactor, perf, docs, style, test, build, ci, chore, or revert
- scope: optional, one short lowercase word (module, package, or area)
- summary: imperative mood, lowercase first letter, no trailing period
- whole line at most 72 characters
- describe the main intent of the change, not a list of files
Output only that line. No quotes, code fences, or explanations. Never call tools.`

type Model = { providerID: string; modelID: string }
const label = (m: Model) => `${m.providerID}/${m.modelID}`

// ---------- args ----------

const args = new Set(process.argv.slice(2))
if (args.has("-h") || args.has("--help")) {
  console.log(`cumit ${c.dim("generate a commit message and commit")}

  -m  pick model
  -y  commit without asking
  -p  print message only`)
  process.exit(0)
}
const pickFlag = args.has("-m")
const yes = args.has("-y")
const printOnly = args.has("-p") || !process.stdin.isTTY

// ---------- opencode ----------

let serverClose = () => {}
let booting: ReturnType<typeof startOpencode> | undefined
const boot = () => (booting ??= startOpencode())
const startOpencode = () => createOpencode({
  port: 0,
  config: {
    share: "disabled",
    autoupdate: false,
    agent: {
      cumit: {
        mode: "primary",
        prompt: SYSTEM,
        permission: { edit: "deny", bash: "deny", webfetch: "deny" },
      },
    },
  } as any,
}).then((oc) => {
  serverClose = oc.server.close
  watchRetries(oc.client)
  return oc.client
})

function exit(code: number): never {
  showCursor()
  serverClose()
  process.exit(code)
}
process.on("SIGINT", () => {
  clearLine()
  exit(130)
})

function fail(msg: string, hint?: string): never {
  clearLine()
  write(`${c.red("✗")} ${msg}\n`)
  if (hint) write(`  ${c.dim(hint)}\n`)
  return exit(1)
}

// opencode silently retries failed requests; watch its retry status so we can
// report the real error (and stop early when the free quota is gone)
class QuotaError extends Error {}
const QUOTA = /usage limit|rate limit|quota|credits|subscribe/i
const onRetry = new Map<string, (msg: string) => void>()
function watchRetries(client: Awaited<ReturnType<typeof startOpencode>>) {
  client.event
    .subscribe()
    .then(async ({ stream }) => {
      for await (const e of stream as AsyncIterable<any>) {
        if (e?.type === "session.status" && e.properties?.status?.type === "retry")
          onRetry.get(e.properties.sessionID)?.(String(e.properties.status.message ?? ""))
      }
    })
    .catch(() => {})
}

// Claude Code's own CLI (claude -p), billed to your Claude plan
const CLAUDE: Model = { providerID: "claude", modelID: "haiku" }
const isClaude = (m: Model) => m.providerID === CLAUDE.providerID

async function freeModels(): Promise<Model[]> {
  const client = await boot()
  const res = await client.config.providers()
  if (!res.data) throw new Error("could not list models")
  const out: Model[] = []
  for (const p of res.data.providers) {
    for (const m of Object.values(p.models) as any[]) {
      if (m.status === "deprecated") continue
      if ((m.cost?.input ?? 1) === 0 && (m.cost?.output ?? 1) === 0) out.push({ providerID: p.id, modelID: m.id })
    }
  }
  return out.sort((a, b) => label(a).localeCompare(label(b)))
}

// ---------- config ----------

async function loadModel(): Promise<Model | undefined> {
  const f = Bun.file(CONFIG_PATH)
  if (!(await f.exists())) return
  try {
    const m = (await f.json()).model
    if (m?.providerID && m?.modelID) return m
  } catch {}
}

async function saveModel(model: Model) {
  await mkdir(join(CONFIG_PATH, ".."), { recursive: true })
  await Bun.write(CONFIG_PATH, JSON.stringify({ model }, null, 2) + "\n")
}

// ---------- tty ----------

function readKey(): Promise<string> {
  return new Promise((resolve) => {
    process.stdin.setRawMode(true)
    process.stdin.resume()
    process.stdin.once("data", (d) => {
      process.stdin.setRawMode(false)
      process.stdin.pause()
      resolve(d.toString())
    })
  })
}

function spinner(text: string) {
  if (!err.isTTY) return () => {}
  const frames = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"
  let i = 0
  hideCursor()
  const id = setInterval(() => {
    clearLine()
    write(`${c.cyan(frames[i++ % frames.length]!)} ${c.dim(text)}`)
  }, 80)
  return () => {
    clearInterval(id)
    clearLine()
    showCursor()
  }
}

async function pick(current?: Model): Promise<Model> {
  if (!process.stdin.isTTY) fail("no model set", "run cumit -m in a terminal")
  const stop = spinner("loading models")
  const hasClaude = !!Bun.which("claude")
  const free = await freeModels().catch((e) => (hasClaude ? [] : fail(e.message)))
  const models = hasClaude ? [CLAUDE, ...free] : free
  stop()
  if (!models.length) fail("no free models found")
  let i = Math.max(0, current ? models.findIndex((m) => label(m) === label(current)) : 0)
  const view = Math.min(models.length, 10)
  hideCursor()
  const render = (first = false) => {
    if (!first) write(`\x1b[${view + 1}A`)
    const top = Math.min(Math.max(0, i - view + 1), models.length - view)
    write(`\r\x1b[2K${c.bold("model")} ${c.dim("↑↓ enter")}\n`)
    for (let j = top; j < top + view; j++) {
      const m = models[j]!
      write(`\r\x1b[2K${j === i ? c.cyan("› " + label(m)) : c.dim("  " + label(m))}\n`)
    }
  }
  render(true)
  while (true) {
    const k = await readKey()
    if (k === "\x1b[A" || k === "k") i = (i - 1 + models.length) % models.length
    else if (k === "\x1b[B" || k === "j") i = (i + 1) % models.length
    else if (k === "\r" || k === "\n") break
    else if (k === "\x03" || k === "\x1b" || k === "q") {
      write(`\x1b[${view + 1}A\x1b[0J`)
      exit(130)
    }
    render()
  }
  write(`\x1b[${view + 1}A\x1b[0J`)
  showCursor()
  const model = models[i]!
  await saveModel(model)
  write(`${c.green("✓")} ${c.dim(label(model))}\n`)
  return model
}

// ---------- git ----------

const git = (...a: string[]) => $`git ${a}`.quiet().nothrow()

async function hasHead() {
  return (await git("rev-parse", "--verify", "-q", "HEAD")).exitCode === 0
}

async function unstage() {
  if (await hasHead()) await git("reset", "-q")
  else await git("rm", "-r", "--cached", "-q", ".")
}

const EXCLUDE = [
  ":(exclude)*.lock",
  ":(exclude)*.lockb",
  ":(exclude)*-lock.json",
  ":(exclude)*-lock.yaml",
  ":(exclude)*.min.js",
  ":(exclude)*.map",
]

async function context() {
  const [stat, diff, log, branch] = await Promise.all([
    git("diff", "--cached", "--stat", "--no-color"),
    git("diff", "--cached", "--no-color", "-U2", "--", ".", ...EXCLUDE),
    git("log", "-n", "5", "--format=%s"),
    git("branch", "--show-current"),
  ])
  let d = diff.text()
  if (d.length > MAX_DIFF) d = d.slice(0, MAX_DIFF) + "\n[diff truncated]"
  const recent = log.exitCode === 0 ? log.text().trim() : ""
  return [
    `Branch: ${branch.text().trim() || "(none)"}`,
    recent && `Recent commits (match their style):\n${recent}`,
    `Files changed:\n${stat.text().trim()}`,
    `Diff:\n${d}`,
    `Write the commit subject line.`,
  ]
    .filter(Boolean)
    .join("\n\n")
}

function clean(raw: string): string {
  const lines = raw
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .split("\n")
    .map((l) => l.trim().replace(/^[`"'*]+|[`"'*]+$/g, "").trim())
    .filter((l) => l && !l.startsWith("```"))
  const line = lines.find((l) => /^[a-z]+(\([^)]*\))?!?: \S/.test(l)) ?? lines[0] ?? ""
  return line.replace(/\.$/, "")
}

async function generateClaude(model: Model, prompt: string): Promise<string> {
  // prettier-ignore
  const p = Bun.spawn([
    "claude", "-p", "--model", model.modelID, "--effort", "low", "--tools", "",
    "--strict-mcp-config", "--setting-sources", "", "--no-session-persistence",
    "--output-format", "json", "--system-prompt", SYSTEM,
  ], { stdin: new Blob([prompt]), stdout: "pipe", stderr: "pipe", timeout: ATTEMPT_MS })
  const [out, errOut] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  if (p.signalCode) throw Object.assign(new Error("timed out"), { name: "TimeoutError" })
  let r: any
  try {
    r = JSON.parse(out)
  } catch {
    throw new Error((errOut || out).trim().split("\n")[0] || `claude exited ${p.exitCode}`)
  }
  if (r.is_error) throw new Error(String(r.result || r.subtype || "request failed").split("\n")[0])
  const msg = clean(String(r.result ?? ""))
  if (!msg) throw new Error("empty response")
  return msg
}

async function generate(model: Model, prompt: string): Promise<string> {
  if (isClaude(model)) return generateClaude(model, prompt)
  const client = await boot().catch((e) => fail(`opencode: ${e.message?.split("\n")[0]}`))
  const session = await client.session.create({ body: { title: "cumit" } })
  if (!session.data) fail("could not create opencode session")
  const id = session.data.id
  const quota = new AbortController()
  let retryMsg = ""
  onRetry.set(id, (msg) => {
    retryMsg = msg.split("\n")[0]!
    if (QUOTA.test(msg)) quota.abort(new QuotaError(retryMsg))
  })
  try {
    const res = await client.session
      .prompt({
        path: { id },
        body: { agent: "cumit", model, parts: [{ type: "text", text: prompt }] },
        signal: AbortSignal.any([quota.signal, AbortSignal.timeout(ATTEMPT_MS)]),
      })
      .catch((e) => {
        if (quota.signal.aborted) throw quota.signal.reason
        if (retryMsg) throw new Error(`timed out (${retryMsg})`)
        throw e
      })
    if (quota.signal.aborted) throw quota.signal.reason
    const e: any = (res.data?.info as any)?.error ?? res.error
    if (e) throw new Error(e.data?.message ?? e.message ?? e.name ?? "request failed")
    const text = (res.data?.parts ?? [])
      .filter((p: any) => p.type === "text")
      .map((p: any) => p.text)
      .join("\n")
    const msg = clean(text)
    if (!msg) throw new Error("empty response")
    return msg
  } finally {
    onRetry.delete(id)
    client.session.delete({ path: { id } }).catch(() => {})
  }
}

// ---------- main ----------

let model = await loadModel()
if (pickFlag || !model) model = await pick(model)

if ((await git("rev-parse", "--is-inside-work-tree")).exitCode !== 0) fail("not a git repository")

let autoStaged = false
if (!(await git("diff", "--cached", "--quiet")).exitCode) {
  await git("add", "-A")
  autoStaged = true
  if (!(await git("diff", "--cached", "--quiet")).exitCode) {
    write(c.dim("nothing to commit\n"))
    exit(0)
  }
}

const abort = async (msg: string, hint?: string): Promise<never> => {
  if (autoStaged) await unstage()
  return fail(msg, hint)
}

const reasonOf = (e: any) => (e?.name === "TimeoutError" ? "timed out" : String(e?.message ?? e).split("\n")[0]!)

// saved model first, then other free models if it fails
async function* candidates(first: Model) {
  yield first
  for (const m of await freeModels().catch(() => [])) if (label(m) !== label(first)) yield m
}

const prompt = await context()
let message = ""
let used = model
let firstReason = ""
let attempts = 0
let quotaHit = false
for await (const m of candidates(model)) {
  if (attempts === MAX_ATTEMPTS) break
  attempts++
  const stop = spinner(m.modelID)
  try {
    message = await generate(m, prompt)
    used = m
  } catch (e) {
    firstReason ||= reasonOf(e)
    quotaHit = e instanceof QuotaError
  } finally {
    stop()
  }
  if (message || quotaHit) break // free models share one quota, no point trying others
}
if (!message && quotaHit) await abort(firstReason, "free quota resets after a while")
if (!message) {
  const others = attempts > 1 ? ` (and ${attempts - 1} other free model${attempts > 2 ? "s" : ""})` : ""
  await abort(`${label(model)}: ${firstReason}${others}`, "cumit -m to switch model")
}
if (used !== model) write(c.dim(`${label(model)}: ${firstReason}, used ${label(used)}\n`))

if (printOnly) {
  if (autoStaged) await unstage()
  console.log(message)
  exit(0)
}

write(`${c.bold(message)}\n`)

let action = "commit"
if (!yes) {
  write(c.dim("enter commit · e edit · esc cancel"))
  hideCursor()
  const k = await readKey()
  clearLine()
  showCursor()
  if (k === "e" || k === "E") action = "edit"
  else if (k !== "\r" && k !== "\n" && k !== "y") action = "cancel"
}

if (action === "cancel") {
  if (autoStaged) await unstage()
  write(`\x1b[1A\r\x1b[2K${c.dim("cancelled")}\n`)
  exit(0)
}

if (action === "edit") {
  message = await editMessage(message)
  if (!message) await abort("empty message")
}

const stopCommit = spinner("committing")
const r = await $`git commit -q -m ${message} 2>&1`.quiet().nothrow()
stopCommit()
if (r.exitCode !== 0) await commitFailed(r.text())

const hash = (await git("rev-parse", "--short", "HEAD")).text().trim()
write(`${c.green("✓")} ${c.dim(hash)}\n`)
exit(0)

async function editMessage(msg: string): Promise<string> {
  const editor = (await git("var", "GIT_EDITOR")).text().trim() || "vi"
  const gitDir = (await git("rev-parse", "--git-dir")).text().trim()
  const file = join(gitDir, "CUMIT_EDITMSG")
  await Bun.write(file, msg + "\n")
  const p = Bun.spawn(["sh", "-c", `${editor} "$1"`, "sh", file], { stdio: ["inherit", "inherit", "inherit"] })
  if ((await p.exited) !== 0) return ""
  return (await Bun.file(file).text())
    .split("\n")
    .filter((l) => !l.startsWith("#"))
    .join("\n")
    .trim()
}

async function commitFailed(output: string): Promise<never> {
  if (autoStaged) await unstage()
  const log = output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").trim()
  const lines = log.split("\n")
  write(`${c.red("✗")} commit failed\n`)
  write(c.dim(lines.slice(-30).join("\n")) + "\n\n")
  const prompt = `Fix this git hook failure:\n\n${log.slice(-6000)}`
  const cmd = `claude ${ansiQuote(prompt)}`
  const copied = Bun.which("pbcopy") && (await $`printf %s ${cmd} | pbcopy`.quiet().nothrow()).exitCode === 0
  write(`${cmd}\n`)
  if (copied) write(c.dim("copied\n"))
  exit(1)
}

// $'...' quoting: one line, no expansion (zsh/bash)
function ansiQuote(s: string): string {
  const body = s
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/\t/g, "\\t")
    .replace(/\r?\n/g, "\\n")
    .replace(/[\x00-\x1f\x7f]/g, "")
  return `$'${body}'`
}
