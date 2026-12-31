// Copyright (c) 2026 UnieAI. All rights reserved.
//! `unieai browser` — lets agent sessions drive the user's own Chrome (their
//! profile, their sign-ins) through the Rabi for Chrome extension.
//!
//! The work is done by `agent-runtime/bin/unieai-browser.mjs` (see
//! docs/unieai/browser-protocol.md): it installs the native messaging host the
//! extension talks to, reports status, and serves the browser tools over MCP.
//! This command finds node and that script and passes the arguments through.
//! It adds the one part the script leaves to it: the
//! `[mcp_servers.unieai_browser]` entry in config.toml, which both engines
//! read, so `unieai browser install` is the only setup step.
//!
//! The script resolves the home directory in its own order, and engines start
//! MCP servers with a reduced environment, so this command passes the home it
//! resolved (`--home`) to every command but `native-host`, whose wrapper
//! carries its own; and an MCP server entry for a home other than the default
//! names it in its arguments.
//!
//! Running it by hand is optional: a session start registers the bridge by
//! itself when it is missing or stale, and adds the MCP server once the
//! extension has connected (see unieai_browser_auto.rs). `install` stays the
//! explicit and repair command, and turns that back on after `uninstall`.
//!
//! `mcp` and `native-host` are protocol streams on stdio (MCP, and Chrome
//! native messaging's length-prefixed binary frames), so nothing of this
//! command's own may reach stdout there. On Unix the process becomes node
//! (`exec`): signals and end of input reach the script with no process in
//! between.

use std::collections::HashMap;
use std::ffi::OsStr;
use std::ffi::OsString;
use std::path::Path;
use std::path::PathBuf;
use std::process::ExitStatus;

use anyhow::Context;
use codex_config::types::McpServerConfig;
use codex_config::types::McpServerTransportConfig;
use codex_core::config::edit::ConfigEditsBuilder;
use codex_core::config::find_codex_home;
use codex_core::config::load_global_mcp_servers;

#[path = "unieai_browser_auto.rs"]
mod auto;
pub use auto::register_on_start;

/// The script, relative to the package root that holds `agent-runtime/`.
const SCRIPT: &str = "agent-runtime/bin/unieai-browser.mjs";
/// Path to the script, when it is not found beside the executable.
const SCRIPT_ENV_VAR: &str = "UNIEAI_BROWSER_SCRIPT";
/// Tells the script that this command registers the MCP server, so its
/// `install` leaves out the config.toml lines it would otherwise print.
const VIA_CLI_ENV_VAR: &str = "UNIEAI_BROWSER_VIA_CLI";
/// The CLI `install` records for the side panel to start the app server with.
const CLI_ENV_VAR: &str = "UNIEAI_BROWSER_CLI";
/// Set by the npm launcher (`<root>/bin/codex.js`) for the binary it runs.
const PACKAGE_ROOT_ENV_VAR: &str = "CODEX_MANAGED_PACKAGE_ROOT";

const MCP_SERVER_NAME: &str = "unieai_browser";
const MCP_COMMAND: &str = "unieai";
const MCP_ARGS: [&str; 2] = ["browser", "mcp"];
const HOME_FLAG: &str = "--home";

const HOME_ERROR: &str = "cannot find the UnieAI Code home directory";
/// How long `install` and `uninstall` wait for an automatic install to end.
const INSTALL_LOCK_WAIT: std::time::Duration = std::time::Duration::from_secs(30);

#[derive(Debug, clap::Parser)]
#[command(arg_required_else_help = true)]
pub struct BrowserCommand {
    #[command(subcommand)]
    subcommand: BrowserSubcommand,
}

#[derive(Debug, PartialEq, clap::Subcommand)]
enum BrowserSubcommand {
    /// Set up the native messaging host the Rabi for Chrome extension talks
    /// to, and add the `unieai_browser` MCP server to config.toml.
    Install(InstallArgs),

    /// Remove what `install` set up, including the MCP server entry it added.
    Uninstall(UninstallArgs),

    /// Show the host, the browsers it is registered with, and live connections.
    Status(StatusArgs),

    /// Serve the browser tools over MCP on stdio (what config.toml runs).
    Mcp(McpArgs),

    /// The native messaging host on stdio. Chrome starts it, with the
    /// calling extension's origin as the first argument.
    #[command(hide = true)]
    NativeHost(NativeHostArgs),

    /// Run the check a session start runs, and with `--wait` wait for the
    /// installer it starts; prints the decision on stderr.
    #[command(hide = true)]
    OnStart(OnStartArgs),
}

#[derive(Debug, PartialEq, clap::Args)]
struct InstallArgs {
    /// Also let this extension id connect; the built-in ids always can (repeatable).
    #[arg(long = "extension-id", value_name = "ID")]
    extension_ids: Vec<String>,

    /// Write the host manifest into this directory only, instead of every
    /// browser found (repeatable).
    #[arg(long = "manifest-dir", value_name = "DIR")]
    manifest_dirs: Vec<PathBuf>,

    /// Print the result as JSON on stdout; this command's own lines go to stderr.
    #[arg(long)]
    json: bool,

    /// Leave config.toml alone: do not add the `unieai_browser` MCP server.
    #[arg(long)]
    no_mcp: bool,

    /// The run a session start or the native host begins: only what is
    /// missing or stale, nothing after `uninstall`, output to the log.
    #[arg(long, hide = true)]
    auto: bool,
}

#[derive(Debug, PartialEq, clap::Args)]
struct OnStartArgs {
    /// Wait for the installer the check starts, if any.
    #[arg(long)]
    wait: bool,
}

#[derive(Debug, PartialEq, clap::Args)]
struct UninstallArgs {
    /// Remove the host manifest from this directory only (repeatable).
    #[arg(long = "manifest-dir", value_name = "DIR")]
    manifest_dirs: Vec<PathBuf>,

    /// Print the result as JSON on stdout; this command's own lines go to stderr.
    #[arg(long)]
    json: bool,
}

#[derive(Debug, PartialEq, clap::Args)]
struct StatusArgs {
    /// Print the result as JSON on stdout; this command's own lines go to stderr.
    #[arg(long)]
    json: bool,
}

#[derive(Debug, PartialEq, clap::Args)]
struct McpArgs {
    /// Passed to the server unchanged: `--home DIR`, `--allow-origin PATTERN` (repeatable).
    #[arg(
        value_name = "ARGS",
        num_args = 0..,
        trailing_var_arg = true,
        allow_hyphen_values = true
    )]
    args: Vec<OsString>,
}

#[derive(Debug, PartialEq, clap::Args)]
struct NativeHostArgs {
    /// Passed to the host unchanged: the origin, and on Windows `--parent-window=<handle>`.
    #[arg(
        value_name = "ARGS",
        num_args = 0..,
        trailing_var_arg = true,
        allow_hyphen_values = true
    )]
    args: Vec<OsString>,
}

impl BrowserSubcommand {
    /// The script's command line for this subcommand, with `--home` first when
    /// `home` is given. `--no-mcp` belongs to this command and is not passed on.
    fn script_args(&self, home: Option<&Path>) -> Vec<OsString> {
        let mut out: Vec<OsString> = vec![self.script_command().into()];
        if let Some(home) = home {
            push_each(&mut out, HOME_FLAG, &[home]);
        }
        let json = match self {
            Self::Install(args) => {
                push_each(&mut out, "--extension-id", &args.extension_ids);
                push_each(&mut out, "--manifest-dir", &args.manifest_dirs);
                if args.auto {
                    out.push("--auto".into());
                }
                args.json
            }
            Self::Uninstall(args) => {
                push_each(&mut out, "--manifest-dir", &args.manifest_dirs);
                args.json
            }
            Self::Status(args) => args.json,
            Self::OnStart(_) => false,
            Self::Mcp(McpArgs { args }) | Self::NativeHost(NativeHostArgs { args }) => {
                out.extend(args.iter().cloned());
                false
            }
        };
        if json {
            out.push("--json".into());
        }
        out
    }

    fn script_command(&self) -> &'static str {
        match self {
            Self::Install(_) => "install",
            Self::Uninstall(_) => "uninstall",
            Self::Status(_) => "status",
            Self::Mcp(_) => "mcp",
            Self::NativeHost(_) => "native-host",
            Self::OnStart(_) => "on-start",
        }
    }

    /// Whether this command handles config.toml for the script. With
    /// `--no-mcp` it does not, so the script's hint about the config lines
    /// stays in.
    fn registers_mcp_server(&self) -> bool {
        match self {
            Self::Install(args) => !args.no_mcp,
            Self::Uninstall(_) | Self::Status(_) => true,
            Self::Mcp(_) | Self::NativeHost(_) | Self::OnStart(_) => false,
        }
    }

    /// Whether the script needs the home this command resolved: not for
    /// `native-host` (its wrapper passes one), nor for `mcp` when its
    /// arguments already name one.
    fn needs_home(&self) -> bool {
        match self {
            Self::Install(_) | Self::Uninstall(_) | Self::Status(_) => true,
            Self::Mcp(McpArgs { args }) => !args.iter().any(|arg| is_home_flag(arg)),
            Self::NativeHost(_) | Self::OnStart(_) => false,
        }
    }
}

/// `--home` or `--home=DIR`.
fn is_home_flag(arg: &OsStr) -> bool {
    let bytes = arg.as_encoded_bytes();
    bytes == HOME_FLAG.as_bytes() || bytes.starts_with(format!("{HOME_FLAG}=").as_bytes())
}

/// `--flag value` once per value, the form the script's command line takes.
fn push_each<T: AsRef<OsStr>>(out: &mut Vec<OsString>, flag: &str, values: &[T]) {
    for value in values {
        out.push(flag.into());
        out.push(value.as_ref().to_os_string());
    }
}

pub async fn run_browser_command(command: BrowserCommand) -> anyhow::Result<()> {
    let subcommand = command.subcommand;
    // Neither looks for node unless there is work: both run unattended.
    match &subcommand {
        BrowserSubcommand::Install(InstallArgs { auto: true, .. }) => {
            if let Ok(codex_home) = find_codex_home() {
                auto::run_auto(&codex_home).await;
            }
            return Ok(());
        }
        BrowserSubcommand::OnStart(OnStartArgs { wait }) => {
            let auto::StartCheck { decision, child } = auto::check_on_start();
            eprintln!("{decision:?}");
            if let Some(mut child) = child
                && *wait
            {
                let status = tokio::task::spawn_blocking(move || child.wait()).await??;
                eprintln!("installer exited with {status}");
            }
            return Ok(());
        }
        _ => {}
    }
    let runtime = BrowserRuntime::locate()?;
    let home = if subcommand.needs_home() {
        Some(find_codex_home().context(HOME_ERROR)?)
    } else {
        None
    };
    let args = subcommand.script_args(home.as_deref().map(script_home).as_deref());
    match &subcommand {
        BrowserSubcommand::Mcp(_) | BrowserSubcommand::NativeHost(_) => runtime.exec(args),
        BrowserSubcommand::OnStart(_) => Ok(()),
        BrowserSubcommand::Install(install) => {
            let codex_home = home.context(HOME_ERROR)?;
            // An automatic run in progress finishes first; one that hangs
            // does not keep the user's command from running.
            let lock = auto::InstallLock::acquire(&codex_home, INSTALL_LOCK_WAIT).await;
            let status = runtime.run(args, subcommand.registers_mcp_server()).await;
            drop(lock);
            exit_on_failure(status?);
            if install.no_mcp {
                // Asked by hand: the extension's first connection does not add it either.
                let _ = auto::record_mcp_state(&codex_home, "declined");
                return Ok(());
            }
            // Not canonicalized: nvm-windows reaches the npm prefix through a
            // symlink, and resolving it would pin the path to one Node version.
            let (command, warning) = mcp_command(cfg!(windows).then(std::env::current_exe));
            if let Some(warning) = warning {
                eprintln!("{warning}");
            }
            let line = register_mcp_server_recorded(&codex_home, &command)
                .await
                .context(
                    "the browser host is installed, but adding the MCP server to config.toml failed",
                )?;
            say(install.json, &line);
            Ok(())
        }
        BrowserSubcommand::Uninstall(uninstall) => {
            let codex_home = home.context(HOME_ERROR)?;
            let lock = auto::InstallLock::acquire(&codex_home, INSTALL_LOCK_WAIT).await;
            let status = runtime.run(args, subcommand.registers_mcp_server()).await;
            drop(lock);
            exit_on_failure(status?);
            if let Some(line) = unregister_mcp_server(&codex_home).await.context(
                "the browser host is removed, but removing the MCP server from config.toml failed",
            )? {
                say(uninstall.json, &line);
            }
            Ok(())
        }
        BrowserSubcommand::Status(status_args) => {
            let codex_home = home.context(HOME_ERROR)?;
            let status = runtime.run(args, subcommand.registers_mcp_server()).await?;
            // The config line does not depend on the host, so it is shown even
            // when the script fails.
            let line = match load_global_mcp_servers(&codex_home).await {
                Ok(servers) => mcp_status_line(servers.get(MCP_SERVER_NAME)),
                Err(err) => format!(
                    "MCP server `{MCP_SERVER_NAME}`: cannot read {}: {err}",
                    config_toml(&codex_home).display()
                ),
            };
            say(status_args.json, &line);
            exit_on_failure(status);
            Ok(())
        }
    }
}

/// node and the script, found.
#[derive(Debug)]
struct BrowserRuntime {
    node: OsString,
    script: PathBuf,
}

impl BrowserRuntime {
    fn locate() -> anyhow::Result<Self> {
        let override_set = std::env::var_os(SCRIPT_ENV_VAR).is_some_and(|value| !value.is_empty());
        let script = script_path(
            codex_tui::locate_agent_runtime_file(SCRIPT, SCRIPT_ENV_VAR),
            override_set,
        )?;
        let node = codex_tui::agent_runtime_node()
            .map_err(|err| anyhow::anyhow!(node_missing_message(&err)))?;
        Ok(Self { node, script })
    }

    /// Run the script to completion with stdio inherited.
    async fn run(&self, args: Vec<OsString>, via_cli: bool) -> anyhow::Result<ExitStatus> {
        self.command(args, via_cli)
            .status()
            .await
            .with_context(|| self.start_error())
    }

    /// The script's command line, with what it hears from this command: that
    /// the MCP server is registered here, the CLI to record, this release.
    fn command(&self, args: Vec<OsString>, via_cli: bool) -> tokio::process::Command {
        let mut command = tokio::process::Command::new(&self.node);
        command.arg(&self.script).args(args);
        if via_cli {
            command.env(VIA_CLI_ENV_VAR, "1");
        }
        if let Some(cli) = cli_for_script(
            std::env::var_os(CLI_ENV_VAR),
            std::env::var_os(PACKAGE_ROOT_ENV_VAR),
            std::env::current_exe().ok(),
        ) {
            command.env(CLI_ENV_VAR, cli);
        }
        command.env(auto::CLI_VERSION_ENV_VAR, auto::CLI_VERSION);
        command
    }

    /// Hand stdio to the script for good: on Unix this process becomes node;
    /// on Windows it waits and exits with node's code.
    fn exec(&self, args: Vec<OsString>) -> anyhow::Result<()> {
        let mut command = std::process::Command::new(&self.node);
        command.arg(&self.script).args(args);
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            let err = command.exec();
            Err(anyhow::Error::new(err).context(self.start_error()))
        }
        #[cfg(not(unix))]
        {
            let status = command.status().with_context(|| self.start_error())?;
            std::process::exit(status.code().unwrap_or(1));
        }
    }

    fn start_error(&self) -> String {
        format!(
            "failed to start {} {}",
            Path::new(&self.node).display(),
            self.script.display()
        )
    }
}

/// The `UNIEAI_BROWSER_CLI` to give the script, None when the user set one:
/// the npm launcher that ran this executable when it is there, else this
/// executable. Without it the script looks the CLI up itself and may record
/// another install found on PATH. Not canonicalized, for the reason given
/// where `install` registers the MCP server.
fn cli_for_script(
    user_set: Option<OsString>,
    package_root: Option<OsString>,
    exe: Option<PathBuf>,
) -> Option<OsString> {
    if user_set.is_some_and(|value| !value.is_empty()) {
        return None;
    }
    let launcher = package_root
        .filter(|root| !root.is_empty())
        .map(|root| PathBuf::from(root).join("bin").join("codex.js"))
        .filter(|launcher| launcher.is_file());
    let path = launcher.or(exe)?;
    Some(match path.to_str() {
        Some(path) => without_verbatim_prefix(path).into(),
        None => path.into_os_string(),
    })
}

/// The script path from the lookup, or an error that says what to do.
fn script_path(found: Option<PathBuf>, override_set: bool) -> anyhow::Result<PathBuf> {
    match found {
        Some(path) if path.is_file() => Ok(path),
        Some(path) if override_set => anyhow::bail!(
            "{SCRIPT_ENV_VAR} points to {}, which is not a file. Point it at {SCRIPT} in a UnieAI Code checkout or install, or unset it.",
            path.display()
        ),
        _ => {
            let exe = std::env::current_exe()
                .map(|exe| format!(" ({})", exe.display()))
                .unwrap_or_default();
            anyhow::bail!(
                "`unieai browser` cannot find {SCRIPT} beside this executable{exe}. \
                 Reinstall UnieAI Code (`npm install -g @unieai/code`), or set {SCRIPT_ENV_VAR} to the script's path."
            )
        }
    }
}

fn node_missing_message(err: &std::io::Error) -> String {
    let major = codex_tui::AGENT_RUNTIME_MIN_NODE_MAJOR;
    format!(
        "`unieai browser` {err}. Install Node.js {major} (for example `nvm install {major}` \
         or `brew install node@{major}`) and run it again; if Node {major} is installed \
         somewhere unusual, set UNIEAI_NODE to its path."
    )
}

/// Exit with the script's code when it failed.
fn exit_on_failure(status: ExitStatus) {
    if !status.success() {
        crate::exit_status::handle_exit_status(status);
    }
}

/// This command's own lines: stderr when stdout carries the script's JSON.
fn say(json: bool, line: &str) {
    if json {
        eprintln!("{line}");
    } else {
        println!("{line}");
    }
}

fn config_toml(codex_home: &Path) -> PathBuf {
    codex_home.join(codex_config::CONFIG_TOML_FILE)
}

/// Where the home is when neither `UNIEAI_HOME` nor `CODEX_HOME` is set.
fn default_home() -> Option<PathBuf> {
    std::env::home_dir().map(|dir| dir.join(".unieai"))
}

fn same_dir(a: &Path, b: &Path) -> bool {
    a == b || matches!((a.canonicalize(), b.canonicalize()), (Ok(a), Ok(b)) if a == b)
}

/// The server arguments `install` registers for `codex_home`: `browser mcp`,
/// plus `--home DIR` unless it is the default home. Engines start MCP servers
/// with a reduced environment, where only the default is found unaided.
fn mcp_server_args(codex_home: &Path, default_home: Option<&Path>) -> anyhow::Result<Vec<String>> {
    let mut args: Vec<String> = MCP_ARGS.iter().map(ToString::to_string).collect();
    if !default_home.is_some_and(|default_home| same_dir(default_home, codex_home)) {
        let home = codex_home.to_str().with_context(|| {
            format!(
                "the home directory {} is not valid UTF-8, which config.toml cannot hold",
                codex_home.display()
            )
        })?;
        args.extend([HOME_FLAG.to_string(), home.to_string()]);
    }
    Ok(args)
}

/// The command `install` registers. Elsewhere the bare `unieai`, which
/// resolves through PATH when a session starts the server, so the entry
/// survives updates and moves of the install. On Windows (`exe` given: this
/// executable's path) the absolute path, since npm installs only
/// `unieai.cmd` there and the uac engine resolves commands without PATHEXT,
/// so it would not find a bare `unieai`. Without a usable path it falls back
/// to the bare name, with a warning to show.
fn mcp_command(exe: Option<std::io::Result<PathBuf>>) -> (String, Option<String>) {
    let why = match exe {
        None => return (MCP_COMMAND.to_string(), None),
        Some(Ok(exe)) => match exe.to_str() {
            Some(exe) => return (without_verbatim_prefix(exe), None),
            None => format!("{} is not valid UTF-8", exe.display()),
        },
        Some(Err(err)) => err.to_string(),
    };
    (
        MCP_COMMAND.to_string(),
        Some(format!(
            "warning: cannot name this executable in config.toml ({why}); the MCP server runs \
             `{MCP_COMMAND}` from PATH, which the uac engine on Windows does not find."
        )),
    )
}

/// The home as the script gets it: without the `\\?\` prefix a home named in
/// `UNIEAI_HOME` or `CODEX_HOME` gets when it is made canonical on Windows,
/// since the script writes it into the wrapper and the manifests Chrome reads.
fn script_home(codex_home: &Path) -> PathBuf {
    match codex_home.to_str() {
        Some(home) => PathBuf::from(without_verbatim_prefix(home)),
        None => codex_home.to_path_buf(),
    }
}

/// `path` without a `\\?\` verbatim prefix (present when the executable was
/// started by such a path), which not every program that starts the command
/// accepts.
fn without_verbatim_prefix(path: &str) -> String {
    match path.strip_prefix(r"\\?\UNC\") {
        Some(share) => format!(r"\\{share}"),
        None => path.strip_prefix(r"\\?\").unwrap_or(path).to_string(),
    }
}

/// Whether `command` runs this CLI: the bare `unieai`, or an absolute path to
/// a `unieai` or `codex` executable (`.exe` allowed, any case). Both forms
/// count on every platform, since config.toml may be shared between machines.
fn is_cli_command(command: &str) -> bool {
    if command == MCP_COMMAND {
        return true;
    }
    let absolute = command.starts_with(['/', '\\'])
        || matches!(command.as_bytes(), [drive, b':', b'/' | b'\\', ..] if drive.is_ascii_alphabetic());
    let file = command
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let stem = file.strip_suffix(".exe").unwrap_or(&file);
    absolute && (stem == MCP_COMMAND || stem == "codex")
}

/// The entry `install` writes, built as `unieai mcp add unieai_browser --
/// <command> browser mcp [--home DIR]` builds it.
fn mcp_server_entry(command: String, args: Vec<String>) -> McpServerConfig {
    McpServerConfig {
        auth: Default::default(),
        transport: McpServerTransportConfig::Stdio {
            command,
            args,
            env: None,
            env_vars: Vec::new(),
            cwd: None,
        },
        environment_id: codex_config::DEFAULT_MCP_SERVER_ENVIRONMENT_ID.to_string(),
        enabled: true,
        required: false,
        startup_readiness: Default::default(),
        supports_parallel_tool_calls: false,
        tool_input_schema_max_bytes: None,
        omit_tools_from: None,
        disabled_reason: None,
        upstream_url: None,
        startup_timeout_sec: None,
        tool_timeout_sec: None,
        default_tools_approval_mode: None,
        enabled_tools: None,
        disabled_tools: None,
        scopes: None,
        oauth: None,
        oauth_resource: None,
        tools: HashMap::new(),
    }
}

/// Whether `server` runs what `install` registers: `<cli> browser mcp`, or
/// `<cli> browser mcp --home DIR` for any DIR (see [`is_cli_command`]), with
/// no environment or working
/// directory of its own. Settings about how the tools are used (enabled,
/// timeouts, approvals) do not make it the user's.
fn is_installed_entry(server: &McpServerConfig) -> bool {
    match &server.transport {
        McpServerTransportConfig::Stdio {
            command,
            args,
            env,
            env_vars,
            cwd,
        } => {
            let (head, rest) = args.split_at(args.len().min(MCP_ARGS.len()));
            is_cli_command(command)
                && head.iter().map(String::as_str).eq(MCP_ARGS)
                && match rest {
                    [] => true,
                    [flag, _home] => flag == HOME_FLAG,
                    _ => false,
                }
                && env.as_ref().is_none_or(HashMap::is_empty)
                && env_vars.is_empty()
                && cwd.is_none()
        }
        McpServerTransportConfig::StreamableHttp { .. } => false,
    }
}

fn describe_server(server: &McpServerConfig) -> String {
    match &server.transport {
        McpServerTransportConfig::Stdio { command, args, .. } => std::iter::once(command.as_str())
            .chain(args.iter().map(String::as_str))
            .collect::<Vec<_>>()
            .join(" "),
        McpServerTransportConfig::StreamableHttp { url, .. } => url.clone(),
    }
}

/// `existing` running `command` instead, when it is the entry `install`
/// writes but names the CLI otherwise (an install that has since moved, or
/// another machine's path). Its arguments and settings stay.
fn with_command(existing: &McpServerConfig, command: &str) -> Option<McpServerConfig> {
    if !is_installed_entry(existing) {
        return None;
    }
    let mut entry = existing.clone();
    match &mut entry.transport {
        McpServerTransportConfig::Stdio { command: old, .. } if old != command => {
            *old = command.to_string();
            Some(entry)
        }
        _ => None,
    }
}

/// Add the MCP server running `command`, or point the entry `install` wrote
/// at `command`; any other entry of that name is left exactly as it is.
/// Returns the line to show.
#[cfg(test)]
async fn register_mcp_server(codex_home: &Path, command: &str) -> anyhow::Result<String> {
    register_mcp_server_with_outcome(codex_home, command)
        .await
        .map(|(_, line)| line)
}

/// [`register_mcp_server`], then `mcp.json`, so the entry is not added again
/// at the extension's next first connection once the user has removed it.
async fn register_mcp_server_recorded(codex_home: &Path, command: &str) -> anyhow::Result<String> {
    let (outcome, line) = register_mcp_server_with_outcome(codex_home, command).await?;
    auto::record_mcp_state(codex_home, outcome).with_context(|| {
        format!(
            "failed to write {}",
            auto::browser_dir(codex_home)
                .join(auto::MCP_STATE_FILE)
                .display()
        )
    })?;
    Ok(line)
}

/// [`register_mcp_server`] with what it did: `added`, `updated` or `kept`.
async fn register_mcp_server_with_outcome(
    codex_home: &Path,
    command: &str,
) -> anyhow::Result<(&'static str, String)> {
    let servers = load_global_mcp_servers(codex_home)
        .await
        .with_context(|| format!("failed to read {}", config_toml(codex_home).display()))?;
    let (entry, done, outcome) = match servers.get(MCP_SERVER_NAME) {
        None => (
            mcp_server_entry(
                command.to_string(),
                mcp_server_args(&script_home(codex_home), default_home().as_deref())?,
            ),
            "Added MCP server",
            "added",
        ),
        Some(existing) => match with_command(existing, command) {
            Some(entry) => (entry, "Updated MCP server", "updated"),
            None => {
                return Ok((
                    "kept",
                    format!(
                        "MCP server `{MCP_SERVER_NAME}` is already configured (`{}`); left it as it is.",
                        describe_server(existing)
                    ),
                ));
            }
        },
    };
    ConfigEditsBuilder::new(codex_home)
        .set_mcp_server(MCP_SERVER_NAME, &entry)?
        .apply()
        .await
        .with_context(|| format!("failed to write {}", config_toml(codex_home).display()))?;
    Ok((
        outcome,
        format!(
            "{done} `{MCP_SERVER_NAME}` (`{}`) in {}.",
            describe_server(&entry),
            config_toml(codex_home).display()
        ),
    ))
}

/// Remove the MCP server if it is the one `install` adds. Returns the line to
/// show, if any.
async fn unregister_mcp_server(codex_home: &Path) -> anyhow::Result<Option<String>> {
    let servers = load_global_mcp_servers(codex_home)
        .await
        .with_context(|| format!("failed to read {}", config_toml(codex_home).display()))?;
    let Some(existing) = servers.get(MCP_SERVER_NAME) else {
        return Ok(None);
    };
    if !is_installed_entry(existing) {
        return Ok(Some(format!(
            "Kept MCP server `{MCP_SERVER_NAME}`: it runs `{}`, which `unieai browser install` did not write.",
            describe_server(existing)
        )));
    }
    let removed = ConfigEditsBuilder::new(codex_home)
        .remove_mcp_server(MCP_SERVER_NAME)
        .apply_and_report_change()
        .await
        .with_context(|| format!("failed to write {}", config_toml(codex_home).display()))?;
    let path = config_toml(codex_home);
    Ok(Some(if removed {
        format!(
            "Removed MCP server `{MCP_SERVER_NAME}` from {}.",
            path.display()
        )
    } else {
        format!(
            "MCP server `{MCP_SERVER_NAME}` comes from a configuration outside {}; left it as it is.",
            path.display()
        )
    }))
}

fn mcp_status_line(server: Option<&McpServerConfig>) -> String {
    match server {
        None => format!(
            "MCP server `{MCP_SERVER_NAME}`: not configured; `unieai browser install` adds it."
        ),
        Some(server) if !server.enabled => format!(
            "MCP server `{MCP_SERVER_NAME}`: configured (`{}`) but disabled (`enabled = false`).",
            describe_server(server)
        ),
        Some(server) if is_installed_entry(server) => format!(
            "MCP server `{MCP_SERVER_NAME}`: configured (`{}`).",
            describe_server(server)
        ),
        Some(server) => format!(
            "MCP server `{MCP_SERVER_NAME}`: configured with a custom command (`{}`).",
            describe_server(server)
        ),
    }
}

#[cfg(test)]
#[path = "unieai_browser_tests.rs"]
mod tests;
