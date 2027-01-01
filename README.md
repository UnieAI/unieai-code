# UnieAI Code

> A locally-run coding agent for your own models — terminal, editor, or embedded.

[![GitHub Stars](https://img.shields.io/github/stars/UnieAI/unieai-code?style=social)](https://github.com/UnieAI/unieai-code/stargazers)
[![GitHub Issues](https://img.shields.io/github/issues/UnieAI/unieai-code)](https://github.com/UnieAI/unieai-code/issues)

<p align="center">
  <a href="#whats-new">What's new</a> · <a href="#what-you-get">What you get</a> · <a href="#quick-start">Quick Start</a> · <a href="#commands">Commands</a> · <a href="#configuration">Config</a> · <a href="#repository-structure">Structure</a> · <a href="#contributing">Contributing</a>
</p>

---

**UnieAI Code** is a coding agent that navigates real repositories — it explores your
code, runs commands, edits files, and verifies its own changes — running against your
own [UnieAI Studio](https://studio.demo.unieai.com) model gateway (Qwen, MiniMax, GLM,
and other open models). Nothing leaves your environment except the model calls you
already make.

It comes in three forms:

| Surface | What it is |
|---|---|
| **CLI** (`unieai`) | A fast Rust terminal agent — interactive TUI or scripted `unieai exec` for CI. |
| **Engine** (`@unieai/code-agent-runtime`) | The coding runtime as an npm library, to embed in your own tools. |
| **VS Code extension** | An in-editor chat panel powered by the same engine. |

The CLI runs a session on one of two engines, picked with `/engine`: **Rabi Harness**
(`rabi`, the default) or **codex**. The embeddable engine
runs on [`@unieai/agent-core`](third_party/unieai-agent-core) — our shared agent loop,
also used by UnieAI Studio.

## What's new

**0.0.51** (2027-01-01) — a model that only calls tools is reminded to say what it is doing,
messages queued with Tab are sent when the turn ends instead of going back to the composer,
and `/usage` always reports your UnieAI plan while the session runs on UnieAI.

**0.0.50** (2026-12-31) — on Windows, Rabi Harness runs shell commands in a WSL 2 sandbox;
Remote Control reconnects after an outage and keeps running when the terminal closes;
`unieai exec` runs on the same engine as the TUI, so a Rabi account works; commands that do
not work yet are hidden; and upstream Codex is merged through 2026-12-28.

**0.0.49** (2026-12-04) — `/new` stays on the UnieAI provider and the folded thinking line
is back in the fullscreen transcript (both broke in 0.0.48), Rabi approval cards show the
command instead of the tool name, and upstream Codex is merged through 2026-12-04
(`exec --cloud`, per-backend runtime settings, clean terminal on exit).

**0.0.48** (2026-12-03) — every window runs at config.toml's reasoning effort and shows
the permissions a resumed session really has, every gateway model gets the effort dial,
Rabi's questions allow multiple choices, and a session opened mid-turn (a second TUI or
Remote Control's browser) shows the turn so far; edits that circle are stopped, Rabi never
contacts DeepSeek, and upstream Codex is merged through 2026-12-03.

**0.0.47** (2026-11-26) — OAuth MCP servers such as UnieAI Space work under Rabi
Harness (sign in once with `/mcp`, tokens stay fresh), resume is several times faster,
the model's thinking shows as one folded line, approval cards show what they ask
about, compaction no longer fires at half the window, a message you send while the
model waits on a command reaches it right away, peer tools run in the window you type
in, and upstream Codex is merged through 2026-11-25.

**0.0.46** (2026-11-23) — reasoning effort is adjustable at last (`/model` ladder,
`Alt+.`/`Alt+,`, `model_reasoning_effort`), the Thinking block shows what the model
actually thought, the agent engine is named **Rabi Harness**, and uac can search your
past sessions (`session_search`) and run long unattended work (`ralph`).

**0.0.45** (2026-11-22) — `unieai mcp login <server> --remote`: finish an MCP server's
OAuth sign-in from a browser on another machine, with PKCE and the token exchange
staying on the machine that runs the CLI.

**0.0.44** (2026-11-22) — `/usage` on a Rabi sign-in draws the plan's real 5-hour and
weekly allowances, and the status line with them; the retired per-feature gauges are gone.

**0.0.43** (2026-11-21) — `unieai kube`: kubectl access to UnieAI Studio vClusters with
15-minute tokens from your Studio sign-in (CI uses a machine identity key in `UNIEAI_MACHINE_KEY`).

**0.0.42** (2026-11-20) — on Windows, a uac session set to Full Access can switch back to Default.

**0.0.41** (2026-11-20) — Rabi sign-ins work again after Rabi moved to rabi.unieai.com (no need
to sign in again), and uac now runs on Rabi, UnieAI's build of the agent harness.

**0.0.40** (2026-11-18) — the uac engine now starts on Windows instead of falling back to codex.

**0.0.39** (2026-10-24) — fixes uac not starting in 0.0.38 (Rabi sign-ins saw a 404),
Windows builds reporting version 0.0.22, and the welcome logo vanishing at launch;
merges upstream Codex through 2026-10-23 and moves uac to rabi-harness 0.2.1-rc.3.

**0.0.38** (2026-10-22) — highlights:

- **Connect a model API** — sign in with UnieAI Rabi (now first), UnieAI Studio, or no
  UnieAI account at all: OpenAI, OpenRouter, DeepSeek, Groq, Together, Mistral, Gemini,
  Ollama, LM Studio or any OpenAI-compatible URL (`unieai login --api <PRESET|URL>`).
- **`/usage` for Studio plans** — 5-hour and weekly windows, extra usage and your wallet;
  billing refusals now say what to do and are not retried.
- **`/tasks`** — subagents and background commands, to open or stop; the agent tree
  under the composer now shows only live work.
- **Fixed on Node 23** — uac turns no longer fail with "ACP agent closed the connection"
  on Node 23 (or 22 before 22.18, 24 before 24.2).
- **Preview** — Artifacts (`publish_artifact`, `unieai artifact`; needs a Rabi sign-in).

Every release, newest first: [CHANGELOG.md](CHANGELOG.md).

## Why it's good

The agent harness matters as much as the model. On **SWE-bench Lite** (300 real GitHub
issues, single attempt, official test judging) with a 35B open model, iterating on the
harness took the resolved rate from **27.7% → 46.0%** — while staying ~2× cheaper per
task than a stock codex-style harness, and with no regression on HumanEval (99%). Full
data and methodology in [`benchmarks/RESULTS.md`](benchmarks/RESULTS.md).

What drives it: a completion contract that refuses "done" until the work is actually
there and verified, tools that report a syntax check the moment you edit, fuzzy-matching
edits that survive whitespace drift, and open-model resilience (empty-response resampling,
`<think>` stripping, stall detection).

## What you get

| Feature | Description |
|---------|-------------|
| **Interactive TUI** | Terminal UI with markdown, thinking blocks, streaming tool output |
| **Non-interactive mode** | `unieai exec` / `unieai review` for CI/CD and automation |
| **Your models** | UnieAI Studio gateway — cloud or on-prem, open models |
| **VS Code panel** | In-editor chat that reads your workspace and edits files |
| **Sandboxing** | Shell commands run in a sandbox; risky actions ask first |
| **Verification built in** | Edits self-check; the agent proves its work before finishing |
| **MCP integration** | Run and manage external MCP servers as tools |
| **Skills & plugins** | Extensible skill definitions and a plugin system |
| **Sessions** | Resume, fork, archive, and delete past sessions |

## Quick Start

### Install the CLI

**macOS / Linux / Windows** (needs Node.js 24.22.3+, or 26.13.1+):

```shell
npm install -g @unieai/code
```

Installs the `unieai` command. For a machine with no network or no Node, each
[GitHub Release](https://github.com/UnieAI/unieai-code/releases) has an offline bundle
per platform: unpack it and run `sh install.sh` (Windows: `install.ps1`). Pin a version
with `npm install -g @unieai/code@<version>`.

**Windows: commands run in WSL 2.** With the default engine (Rabi Harness), shell
commands run in your WSL distribution under bubblewrap, and file edits stay on Windows.
Set it up once, in PowerShell:

```powershell
wsl --install                                   # then restart Windows
wsl -u root apt-get install -y bubblewrap       # Ubuntu / Debian
```

Install the tools your project needs (node, python, …) in WSL too. Without a working
WSL, UnieAI Code does not start a session and says what to install.
`UNIEAI_WINDOWS_SANDBOX=native` uses the weaker native Windows sandbox instead, and `UNIEAI_WSL_DISTRO` picks a distribution other than the default.
The codex engine keeps its own Windows sandbox.

### Run

```shell
unieai                          # interactive session
unieai "fix all type errors"    # start with a prompt
```

### Sign in

```shell
unieai login --studio-url https://studio.demo.unieai.com
```

Opens a device-code flow in your browser; once confirmed, your model list is saved to
`~/.unieai/unieai.json`. For on-prem deployments, point `--studio-url` at your Studio
endpoint — the inference gateway is auto-derived (`studio.` → `api.`). For a UnieAI
Rabi account, use `unieai login --rabi` (runs on Rabi Harness). `unieai login sync`
refreshes the model list from your account.

### Use in VS Code

Install the **UnieAI Code** extension from the marketplace, sign in when prompted, and
open the panel from the activity bar.

### Embed the engine

```shell
npm install @unieai/code-agent-runtime
```

See [`agent-runtime/README.md`](agent-runtime/README.md) for the API.

## Commands

```shell
unieai [OPTIONS] [PROMPT]        # interactive TUI
```

| Command | Description |
|---------|-------------|
| `unieai exec PROMPT` | Run the agent non-interactively |
| `unieai review --diff PATH` | Non-interactive code review |
| `unieai resume` / `fork` | Resume or fork a previous session |
| `unieai login` / `logout` | Manage UnieAI Studio (or `--rabi`) credentials |
| `unieai kube kubeconfig <vCluster>` | kubectl access to a UnieAI Studio vCluster: a kubeconfig that signs in through `unieai kube token` (15-minute tokens) |
| `unieai mcp` | Manage external MCP servers |
| `unieai peers mcp` | Let Claude Code or another MCP client talk to your sessions |
| `unieai sandbox` | Run a command in the sandbox |
| `unieai doctor` | Diagnose install, config, auth, and runtime health |
| `unieai update` | Update to the latest version |

UnieAI's own slash commands in the TUI (alongside the usual `/model`, `/permissions`,
`/compact`, `/resume`, … — see [docs/slash_commands.md](./docs/slash_commands.md)):

| Command | Description |
|---------|-------------|
| `/engine [codex\|rabi]` | Switch the agent engine for new sessions (Rabi Harness modes: `/engine standard`, `/engine minimal`) |
| `/context` | Show what is using the context window (Rabi Harness) |
| `/loop [interval] <prompt>` | Repeat a prompt; `/loop` lists loops, `/loop stop` ends them (Rabi Harness) |
| `/peers` / `/peer` | Browse or message other UnieAI Code sessions on this machine |
| Esc Esc | Rewind to an earlier message; on Rabi Harness, optionally restore the files too |

### Remote Control (preview)

Watch, steer and approve a running session from a phone or browser: `/remote-control` in the
TUI, or `unieai remote-control` in a shell.

| Part | Status |
|---|---|
| UnieAI Code | Ready: pairing by link or QR code, reconnect after an outage, keeps running when the terminal closes, device list and revoke |
| Rabi (`rabi.unieai.com`) | **Not open yet.** The command says so and stops; nothing on your computer needs fixing |
| A relay you host | Works today: `unieai remote-control start --relay <URL>` |

Known limits: it needs the Rabi Harness engine, your computer has to stay on and online, and
replies appear a block at a time rather than word by word. Traffic is end-to-end encrypted; the
relay sees only ciphertext.

### Move to the cloud (preview)

Hand a conversation and its project to your Rabi workspace, turn your computer off, and bring the
result back later as a Git branch.

| Command | Does |
|---|---|
| `/cloud` | Lists what would be sent and what would stay. Sends nothing |
| `/cloud send [what to do next]` | Moves it; with text, Rabi continues right away |
| `/cloud status`, `unieai cloud status` | Where each move stands, with its link |
| `/cloud pull`, `unieai cloud pull [id]` | Puts the cloud's work on a new branch; your files and other branches are unchanged |

| Part | Status |
|---|---|
| UnieAI Code | Ready |
| Rabi (`rabi.unieai.com`) | **Not open yet.** The commands say so and send nothing |

Uncommitted changes and new files go along. Files that usually hold credentials (`.env`, keys) and
files ignored by Git stay; the whole conversation goes, including what its commands printed. It
needs the Rabi Harness engine, a Git project of at most 200 MB without Git LFS, and a Rabi sign-in
made after Rabi opens it (`unieai login --rabi`).

## Configuration

CLI config lives in `~/.unieai/config.toml` (approval policy, sandbox, models, MCP
servers, skills). See the [Config Reference](./docs/config.md); run `unieai doctor` to
diagnose issues.

## Repository Structure

```
├── codex-rs/                     # Rust CLI (TUI, exec, sandbox, app-server)
├── agent-runtime/                # @unieai/code-agent-runtime — engines (npm), incl. the Rabi Harness server
│   ├── bin/unieai-uac-server.mjs #   drives Rabi Harness for the TUI
│   ├── src/engine.mjs            #   one turn on the agent-core loop + coding layer
│   └── src/tools.mjs             #   bash / read / write / edit (sandboxed, verifying)
├── third_party/
│   └── unieai-agent-core/        # @unieai/agent-core — shared agent loop (submodule)
├── sdks/vscode/                  # VS Code extension
├── benchmarks/                   # HumanEval + SWE-bench harness and results
├── docs/                         # Documentation
└── sdk/                          # Python and TypeScript SDKs
```

## Contributing

See [docs/contributing.md](./docs/contributing.md) for setup and build instructions.
The CLI is a Rust project; the engines are Node (≥ 22 for Rabi Harness). Each release adds an
entry to [CHANGELOG.md](CHANGELOG.md) — see the note at its top. Clone with submodules:

```shell
git clone --recursive https://github.com/UnieAI/unieai-code.git
```

## License

Apache-2.0 — see [LICENSE](LICENSE).
