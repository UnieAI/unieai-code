// Copyright (c) 2026 UnieAI. All rights reserved.
use super::*;
use clap::CommandFactory;
use clap::Parser;
use clap::error::ErrorKind;
use pretty_assertions::assert_eq;

/// The home `run_browser_command` would resolve, in these tests.
const HOME: &str = "/home/u/.unieai-test";

fn parse(args: &[&str]) -> BrowserSubcommand {
    let mut argv = vec!["browser"];
    argv.extend_from_slice(args);
    BrowserCommand::try_parse_from(argv)
        .expect("parse")
        .subcommand
}

/// The script's command line, with the home passed as `run_browser_command`
/// passes it.
fn forwarded(args: &[&str]) -> Vec<String> {
    let subcommand = parse(args);
    let home = subcommand.needs_home().then(|| Path::new(HOME));
    subcommand
        .script_args(home)
        .into_iter()
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect()
}

fn ours(args: &[&str]) -> McpServerConfig {
    mcp_server_entry(
        MCP_COMMAND.to_string(),
        args.iter().map(ToString::to_string).collect(),
    )
}

#[test]
fn install_forwards_repeated_flags_and_keeps_no_mcp_to_itself() {
    let parsed = parse(&[
        "install",
        "--extension-id",
        "aaa",
        "--manifest-dir",
        "/tmp/one",
        "--extension-id",
        "bbb",
        "--manifest-dir",
        "rel/two",
        "--json",
        "--no-mcp",
    ]);
    assert_eq!(
        parsed,
        BrowserSubcommand::Install(InstallArgs {
            extension_ids: vec!["aaa".to_string(), "bbb".to_string()],
            manifest_dirs: vec![PathBuf::from("/tmp/one"), PathBuf::from("rel/two")],
            json: true,
            no_mcp: true,
            auto: false,
        })
    );
    assert_eq!(
        forwarded(&[
            "install",
            "--extension-id",
            "aaa",
            "--extension-id",
            "bbb",
            "--manifest-dir",
            "/tmp/one",
            "--manifest-dir",
            "rel/two",
            "--json",
            "--no-mcp",
        ]),
        vec![
            "install",
            "--home",
            HOME,
            "--extension-id",
            "aaa",
            "--extension-id",
            "bbb",
            "--manifest-dir",
            "/tmp/one",
            "--manifest-dir",
            "rel/two",
            "--json",
        ]
    );
    assert_eq!(forwarded(&["install"]), vec!["install", "--home", HOME]);
}

#[test]
fn install_tells_the_script_the_cli_registers_unless_no_mcp() {
    assert!(parse(&["install"]).registers_mcp_server());
    assert!(!parse(&["install", "--no-mcp"]).registers_mcp_server());
    assert!(parse(&["uninstall"]).registers_mcp_server());
    assert!(parse(&["status"]).registers_mcp_server());
    assert!(!parse(&["mcp"]).registers_mcp_server());
    assert!(!parse(&["native-host"]).registers_mcp_server());
}

#[test]
fn uninstall_and_status_forward_their_arguments_after_the_home() {
    assert_eq!(
        forwarded(&[
            "uninstall",
            "--manifest-dir",
            "/a",
            "--manifest-dir",
            "/b",
            "--json"
        ]),
        vec![
            "uninstall",
            "--home",
            HOME,
            "--manifest-dir",
            "/a",
            "--manifest-dir",
            "/b",
            "--json"
        ]
    );
    assert_eq!(forwarded(&["uninstall"]), vec!["uninstall", "--home", HOME]);
    assert_eq!(
        forwarded(&["status", "--json"]),
        vec!["status", "--home", HOME, "--json"]
    );
    assert_eq!(forwarded(&["status"]), vec!["status", "--home", HOME]);
}

#[test]
fn mcp_forwards_its_arguments_and_adds_the_home_only_when_none_is_named() {
    assert_eq!(forwarded(&["mcp"]), vec!["mcp", "--home", HOME]);
    assert_eq!(
        forwarded(&[
            "mcp",
            "--allow-origin",
            "https://*.example.com",
            "--allow-origin",
            "http://localhost:*"
        ]),
        vec![
            "mcp",
            "--home",
            HOME,
            "--allow-origin",
            "https://*.example.com",
            "--allow-origin",
            "http://localhost:*"
        ]
    );
    assert_eq!(
        forwarded(&["mcp", "--home", "/srv/h", "--allow-origin", "x"]),
        vec!["mcp", "--home", "/srv/h", "--allow-origin", "x"]
    );
    assert_eq!(
        forwarded(&["mcp", "--allow-origin", "x", "--home=/srv/h"]),
        vec!["mcp", "--allow-origin", "x", "--home=/srv/h"]
    );
    // Only the flag itself names a home.
    assert!(parse(&["mcp", "--homepage"]).needs_home());
}

#[test]
fn native_host_forwards_whatever_chrome_passes_and_no_home() {
    assert_eq!(
        forwarded(&[
            "native-host",
            "chrome-extension://pihcajjedfmkcahgjkkfjhjblhifehjj/",
            "--parent-window=1234",
        ]),
        vec![
            "native-host",
            "chrome-extension://pihcajjedfmkcahgjkkfjhjblhifehjj/",
            "--parent-window=1234",
        ]
    );
    assert_eq!(
        forwarded(&[
            "native-host",
            "--home",
            "/h",
            "chrome-extension://x/",
            "--json"
        ]),
        vec![
            "native-host",
            "--home",
            "/h",
            "chrome-extension://x/",
            "--json"
        ]
    );
    assert_eq!(forwarded(&["native-host"]), vec!["native-host"]);
    assert!(!parse(&["native-host"]).needs_home());
}

#[test]
fn native_host_is_hidden_from_help() {
    let help = BrowserCommand::command().render_help().to_string();
    for shown in ["install", "uninstall", "status", "mcp"] {
        assert!(help.contains(shown), "{shown} missing from:\n{help}");
    }
    assert!(!help.contains("native-host"), "{help}");
}

#[test]
fn bare_browser_prints_help_and_unknown_commands_fail() {
    let bare = BrowserCommand::try_parse_from(["browser"]).expect_err("needs a subcommand");
    assert_eq!(
        bare.kind(),
        ErrorKind::DisplayHelpOnMissingArgumentOrSubcommand
    );
    assert!(bare.to_string().contains("install"), "{bare}");

    let unknown =
        BrowserCommand::try_parse_from(["browser", "frobnicate"]).expect_err("unknown subcommand");
    assert_eq!(unknown.kind(), ErrorKind::InvalidSubcommand);

    let unknown_flag = BrowserCommand::try_parse_from(["browser", "status", "--verbose"])
        .expect_err("status has no --verbose");
    assert_eq!(unknown_flag.kind(), ErrorKind::UnknownArgument);
}

fn stdio_server(command: &str, args: &[&str]) -> McpServerConfig {
    let mut server = ours(&["browser", "mcp"]);
    server.transport = McpServerTransportConfig::Stdio {
        command: command.to_string(),
        args: args.iter().map(ToString::to_string).collect(),
        env: None,
        env_vars: Vec::new(),
        cwd: None,
    };
    server
}

#[test]
fn only_the_entries_install_writes_count_as_ours() {
    assert!(is_installed_entry(&ours(&["browser", "mcp"])));
    assert!(is_installed_entry(&ours(&[
        "browser",
        "mcp",
        "--home",
        "/srv/unieai"
    ])));

    let mut disabled = ours(&["browser", "mcp"]);
    disabled.enabled = false;
    disabled.tool_timeout_sec = Some(std::time::Duration::from_secs(5));
    assert!(is_installed_entry(&disabled));

    // The absolute path install writes on Windows, as read on any machine.
    for command in [
        r"C:\Users\u\AppData\Roaming\npm\node_modules\@unieai\code\vendor\bin\codex.exe",
        "D:/tools/UNIEAI.EXE",
        r"\\server\share\unieai.exe",
        "/opt/homebrew/bin/unieai",
        "/usr/local/bin/codex",
    ] {
        assert!(
            is_installed_entry(&stdio_server(command, &["browser", "mcp"])),
            "{command}"
        );
    }

    for (command, args) in [
        (
            "node",
            &["/dev/agent-runtime/bin/unieai-browser.mjs", "mcp"][..],
        ),
        ("codex", &["browser", "mcp"][..]),
        ("unieai.exe", &["browser", "mcp"][..]),
        ("bin/unieai", &["browser", "mcp"][..]),
        (r"C:\npm\unieai.cmd", &["browser", "mcp"][..]),
        ("/usr/bin/unieai-dev", &["browser", "mcp"][..]),
        ("/usr/bin/node", &["browser", "mcp"][..]),
        (r"C:\bin\codex.exe", &["browser", "mcp", "--verbose"][..]),
        ("unieai", &["browser", "mcp", "--verbose"][..]),
        ("unieai", &["browser", "mcp", "--home"][..]),
        ("unieai", &["browser", "mcp", "--allow-origin", "x"][..]),
        (
            "unieai",
            &["browser", "mcp", "--home", "/h", "--allow-origin", "x"][..],
        ),
        ("unieai", &["peers", "mcp"][..]),
        ("unieai", &["browser"][..]),
    ] {
        assert!(
            !is_installed_entry(&stdio_server(command, args)),
            "{command} {args:?}"
        );
    }

    let mut with_env = ours(&["browser", "mcp"]);
    if let McpServerTransportConfig::Stdio { env, .. } = &mut with_env.transport {
        *env = Some(HashMap::from([(
            "UNIEAI_BROWSER_HOST".to_string(),
            "42".to_string(),
        )]));
    }
    assert!(!is_installed_entry(&with_env));

    let mut http = ours(&["browser", "mcp"]);
    http.transport = McpServerTransportConfig::StreamableHttp {
        url: "http://127.0.0.1:9/mcp".to_string(),
        bearer_token_env_var: None,
        http_headers: None,
        env_http_headers: None,
        http_headers_helper: None,
        http_headers_helper_env_vars: None,
    };
    assert!(!is_installed_entry(&http));
}

#[test]
fn the_registered_server_names_the_home_unless_it_is_the_default() {
    let root = tempfile::tempdir().expect("tempdir");
    let default_home = root.path().join(".unieai");
    std::fs::create_dir(&default_home).expect("mkdir");
    let other = root.path().join("other-home");
    std::fs::create_dir(&other).expect("mkdir");
    let alias = root.path().join("alias");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&default_home, &alias).expect("symlink");

    assert_eq!(
        mcp_server_args(&default_home, Some(&default_home)).expect("args"),
        vec!["browser", "mcp"]
    );
    #[cfg(unix)]
    assert_eq!(
        mcp_server_args(&alias, Some(&default_home)).expect("args"),
        vec!["browser", "mcp"]
    );
    let other_str = other.to_str().expect("utf-8");
    assert_eq!(
        mcp_server_args(&other, Some(&default_home)).expect("args"),
        vec!["browser", "mcp", "--home", other_str]
    );
    assert_eq!(
        mcp_server_args(&other, /*default_home*/ None).expect("args"),
        vec!["browser", "mcp", "--home", other_str]
    );
}

#[test]
fn windows_registers_the_executable_path_and_others_the_bare_name() {
    assert_eq!(mcp_command(/*exe*/ None), ("unieai".to_string(), None));
    for (exe, written) in [
        (r"C:\npm\codex.exe", r"C:\npm\codex.exe"),
        (r"\\?\C:\npm\codex.exe", r"C:\npm\codex.exe"),
        (r"\\?\UNC\srv\share\codex.exe", r"\\srv\share\codex.exe"),
    ] {
        assert_eq!(
            mcp_command(Some(Ok(PathBuf::from(exe)))),
            (written.to_string(), None),
            "{exe}"
        );
    }

    let (command, warning) = mcp_command(Some(Err(std::io::Error::other("gone"))));
    assert_eq!(command, "unieai");
    assert!(
        warning
            .as_deref()
            .is_some_and(|warning| warning.contains("(gone)")),
        "{warning:?}"
    );
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let exe = PathBuf::from(OsStr::from_bytes(b"/opt/\xff/unieai"));
        let (command, warning) = mcp_command(Some(Ok(exe)));
        assert_eq!(command, "unieai");
        assert!(
            warning
                .as_deref()
                .is_some_and(|warning| warning.contains("not valid UTF-8")),
            "{warning:?}"
        );
    }
}

#[tokio::test]
async fn install_writes_the_entry_once_and_uninstall_removes_it() -> anyhow::Result<()> {
    let home = tempfile::tempdir()?;
    let config = home.path().join("config.toml");
    std::fs::write(&config, "model = \"keep-me\"\n")?;

    // A temporary home is never the default one, so the entry names it.
    let added = register_mcp_server(home.path(), MCP_COMMAND).await?;
    assert_eq!(
        added,
        format!(
            "Added MCP server `unieai_browser` (`unieai browser mcp --home {}`) in {}.",
            home.path().display(),
            config.display()
        )
    );
    let written = std::fs::read_to_string(&config)?;
    assert!(written.contains("model = \"keep-me\""), "{written}");
    assert!(
        written.contains("[mcp_servers.unieai_browser]"),
        "{written}"
    );
    let servers = load_global_mcp_servers(home.path()).await?;
    let entry = servers.get(MCP_SERVER_NAME).expect("written");
    assert!(is_installed_entry(entry), "{entry:?}");

    let again = register_mcp_server(home.path(), MCP_COMMAND).await?;
    assert!(again.contains("already configured"), "{again}");
    assert_eq!(std::fs::read_to_string(&config)?, written);

    let removed = unregister_mcp_server(home.path()).await?;
    assert!(
        removed
            .as_deref()
            .is_some_and(|line| line.starts_with("Removed MCP server")),
        "{removed:?}"
    );
    assert!(
        !load_global_mcp_servers(home.path())
            .await?
            .contains_key(MCP_SERVER_NAME)
    );
    assert_eq!(unregister_mcp_server(home.path()).await?, None);
    Ok(())
}

#[tokio::test]
async fn install_points_its_own_entry_at_the_current_executable() -> anyhow::Result<()> {
    let home = tempfile::tempdir()?;
    let config = home.path().join("config.toml");
    std::fs::write(
        &config,
        "[mcp_servers.unieai_browser]\n\
         command = \"unieai\"\n\
         args = [\"browser\", \"mcp\", \"--home\", \"/srv/h\"]\n\
         tool_timeout_sec = 5.0\n",
    )?;
    let exe = r"C:\Users\u\npm\codex.exe";

    let updated = register_mcp_server(home.path(), exe).await?;
    assert_eq!(
        updated,
        format!(
            "Updated MCP server `unieai_browser` (`{exe} browser mcp --home /srv/h`) in {}.",
            config.display()
        )
    );
    let servers = load_global_mcp_servers(home.path()).await?;
    let entry = servers.get(MCP_SERVER_NAME).expect("written");
    assert_eq!(
        entry.transport,
        stdio_server(exe, &["browser", "mcp", "--home", "/srv/h"]).transport
    );
    assert_eq!(
        entry.tool_timeout_sec,
        Some(std::time::Duration::from_secs(5))
    );

    let written = std::fs::read_to_string(&config)?;
    let again = register_mcp_server(home.path(), exe).await?;
    assert!(again.contains("already configured"), "{again}");
    assert_eq!(std::fs::read_to_string(&config)?, written);

    let removed = unregister_mcp_server(home.path()).await?;
    assert!(
        removed
            .as_deref()
            .is_some_and(|line| line.starts_with("Removed MCP server")),
        "{removed:?}"
    );
    Ok(())
}

#[tokio::test]
async fn a_customised_entry_is_neither_replaced_nor_removed() -> anyhow::Result<()> {
    let home = tempfile::tempdir()?;
    let config = home.path().join("config.toml");
    let custom = "[mcp_servers.unieai_browser]\n\
                  command = \"node\"\n\
                  args = [\"/src/agent-runtime/bin/unieai-browser.mjs\", \"mcp\"]\n";
    std::fs::write(&config, custom)?;

    let install = register_mcp_server(home.path(), r"C:\npm\codex.exe").await?;
    assert_eq!(
        install,
        "MCP server `unieai_browser` is already configured \
         (`node /src/agent-runtime/bin/unieai-browser.mjs mcp`); left it as it is."
    );
    assert_eq!(std::fs::read_to_string(&config)?, custom);

    let uninstall = unregister_mcp_server(home.path()).await?;
    assert!(
        uninstall
            .as_deref()
            .is_some_and(|line| line.starts_with("Kept MCP server `unieai_browser`")),
        "{uninstall:?}"
    );
    assert_eq!(std::fs::read_to_string(&config)?, custom);
    Ok(())
}

#[test]
fn status_line_names_what_is_configured() {
    assert_eq!(
        mcp_status_line(None),
        "MCP server `unieai_browser`: not configured; `unieai browser install` adds it."
    );
    assert_eq!(
        mcp_status_line(Some(&ours(&["browser", "mcp"]))),
        "MCP server `unieai_browser`: configured (`unieai browser mcp`)."
    );
    assert_eq!(
        mcp_status_line(Some(&ours(&["browser", "mcp", "--home", "/srv/h"]))),
        "MCP server `unieai_browser`: configured (`unieai browser mcp --home /srv/h`)."
    );
    assert_eq!(
        mcp_status_line(Some(&stdio_server(
            r"C:\npm\codex.exe",
            &["browser", "mcp"]
        ))),
        r"MCP server `unieai_browser`: configured (`C:\npm\codex.exe browser mcp`)."
    );
    assert_eq!(
        mcp_status_line(Some(&stdio_server("node", &["x.mjs", "mcp"]))),
        "MCP server `unieai_browser`: configured with a custom command (`node x.mjs mcp`)."
    );
}

#[test]
fn the_script_is_found_by_override_beside_the_executable_or_beside_the_uac_server() {
    let root = tempfile::tempdir().expect("tempdir");
    let package = root.path().join("package");
    let script = package.join(SCRIPT);
    std::fs::create_dir_all(script.parent().expect("parent")).expect("mkdir");
    std::fs::write(&script, "").expect("write");
    let packaged_exe = package.join("vendor/aarch64-apple-darwin/bin/codex");
    let hoisted_exe = root
        .path()
        .join("code-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex");
    let uac_server = package.join("agent-runtime/bin/unieai-uac-server.mjs");

    // The override wins, as given, even over a script beside the executable.
    assert_eq!(
        codex_tui::find_agent_runtime_file(
            SCRIPT,
            Some(OsString::from("/elsewhere/unieai-browser.mjs")),
            Some(&packaged_exe),
            /*uac_server*/ None,
        ),
        Some(PathBuf::from("/elsewhere/unieai-browser.mjs"))
    );
    // An empty override counts as unset.
    assert_eq!(
        codex_tui::find_agent_runtime_file(
            SCRIPT,
            Some(OsString::new()),
            Some(&packaged_exe),
            /*uac_server*/ None
        ),
        Some(script.clone())
    );
    assert_eq!(
        codex_tui::find_agent_runtime_file(
            SCRIPT,
            /*override_path*/ None,
            Some(&hoisted_exe),
            Some(&uac_server)
        ),
        Some(script)
    );
    assert_eq!(
        codex_tui::find_agent_runtime_file(
            SCRIPT,
            /*override_path*/ None,
            Some(&hoisted_exe),
            /*uac_server*/ None
        ),
        None
    );
}

#[test]
fn a_missing_script_says_which_and_what_to_do() {
    let root = tempfile::tempdir().expect("tempdir");
    let missing = root.path().join("nope.mjs");

    let from_override = script_path(Some(missing.clone()), /*override_set*/ true)
        .expect_err("missing override")
        .to_string();
    assert!(
        from_override.starts_with(&format!(
            "UNIEAI_BROWSER_SCRIPT points to {}, which is not a file.",
            missing.display()
        )),
        "{from_override}"
    );

    let not_found = script_path(/*found*/ None, /*override_set*/ false)
        .expect_err("not found")
        .to_string();
    assert!(
        not_found.starts_with(
            "`unieai browser` cannot find agent-runtime/bin/unieai-browser.mjs beside this executable"
        ),
        "{not_found}"
    );
    assert!(
        not_found.contains("set UNIEAI_BROWSER_SCRIPT"),
        "{not_found}"
    );

    let present = root.path().join("unieai-browser.mjs");
    std::fs::write(&present, "").expect("write");
    assert_eq!(
        script_path(Some(present.clone()), /*override_set*/ true).expect("found"),
        present
    );
}

#[test]
fn an_old_node_gets_install_advice() {
    let err = std::io::Error::other("needs Node.js 22 or newer; the node on PATH is Node 20");
    assert_eq!(
        node_missing_message(&err),
        "`unieai browser` needs Node.js 22 or newer; the node on PATH is Node 20. Install \
         Node.js 22 (for example `nvm install 22` or `brew install node@22`) and run it again; \
         if Node 22 is installed somewhere unusual, set UNIEAI_NODE to its path."
    );
}

#[test]
fn the_script_hears_which_cli_ran_install_unless_the_user_named_one() {
    let root = tempfile::tempdir().expect("tempdir");
    let launcher = root.path().join("bin").join("codex.js");
    std::fs::create_dir_all(launcher.parent().expect("parent")).expect("mkdir");
    std::fs::write(&launcher, "").expect("write");
    let exe = PathBuf::from("/opt/unieai/codex");
    let root_var = Some(root.path().as_os_str().to_os_string());

    // The user's value stands; an empty one counts as unset.
    assert_eq!(
        cli_for_script(
            Some(OsString::from("/mine/unieai")),
            root_var.clone(),
            Some(exe.clone())
        ),
        None
    );
    assert_eq!(
        cli_for_script(Some(OsString::new()), root_var.clone(), Some(exe.clone())),
        Some(launcher.clone().into_os_string())
    );
    // The npm launcher that ran this executable, when it is there.
    assert_eq!(
        cli_for_script(/*user_set*/ None, root_var, Some(exe.clone())),
        Some(launcher.into_os_string())
    );
    // Else this executable.
    assert_eq!(
        cli_for_script(
            /*user_set*/ None,
            Some(root.path().join("missing").into_os_string()),
            Some(exe.clone())
        ),
        Some(exe.clone().into_os_string())
    );
    assert_eq!(
        cli_for_script(
            /*user_set*/ None,
            Some(OsString::new()),
            Some(exe.clone())
        ),
        Some(exe.clone().into_os_string())
    );
    assert_eq!(
        cli_for_script(
            /*user_set*/ None,
            /*package_root*/ None,
            Some(exe.clone())
        ),
        Some(exe.into_os_string())
    );
    assert_eq!(
        cli_for_script(
            /*user_set*/ None,
            /*package_root*/ None,
            Some(PathBuf::from(
                r"\\?\C:\Users\u\AppData\Roaming\npm\unieai.exe"
            ))
        ),
        Some(OsString::from(r"C:\Users\u\AppData\Roaming\npm\unieai.exe"))
    );
    assert_eq!(
        cli_for_script(
            /*user_set*/ None, /*package_root*/ None, /*exe*/ None
        ),
        None
    );
}

#[test]
fn the_automatic_install_and_the_start_check_are_hidden() {
    assert_eq!(
        forwarded(&["install", "--auto"]),
        vec!["install", "--home", HOME, "--auto"]
    );
    assert_eq!(
        parse(&["on-start", "--wait"]),
        BrowserSubcommand::OnStart(OnStartArgs { wait: true })
    );
    let help = BrowserCommand::command().render_long_help().to_string();
    assert!(!help.contains("on-start"), "{help}");
    let install_help = BrowserCommand::command()
        .find_subcommand_mut("install")
        .expect("install")
        .render_long_help()
        .to_string();
    assert!(!install_help.contains("--auto"), "{install_help}");
}

#[test]
fn the_script_gets_the_home_without_a_verbatim_prefix() {
    assert_eq!(
        script_home(Path::new(r"\\?\C:\Users\u\.unieai")),
        PathBuf::from(r"C:\Users\u\.unieai")
    );
    assert_eq!(
        script_home(Path::new("/home/u/.unieai")),
        PathBuf::from("/home/u/.unieai")
    );
}
