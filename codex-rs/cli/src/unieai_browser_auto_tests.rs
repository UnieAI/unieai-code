// Copyright (c) 2026 UnieAI. All rights reserved.
use super::*;
use pretty_assertions::assert_eq;

fn facts(host: HostFacts) -> Facts {
    Facts {
        turned_off_by_user: false,
        host,
        extension_connected: false,
        mcp_dealt_with: false,
    }
}

fn host_only(why: Stale) -> Decision {
    Decision::Do(Plan {
        host: Some(why),
        mcp: false,
    })
}

#[test]
fn a_start_registers_only_what_is_missing_or_stale() {
    let ok = HostFacts::up_to_date();
    assert_eq!(decide(&facts(ok)), Decision::UpToDate);

    let missing = HostFacts {
        record: RecordState::Missing,
        ..ok
    };
    assert_eq!(decide(&facts(missing)), host_only(Stale::NotInstalled));
    let unreadable = HostFacts {
        record: RecordState::Unreadable,
        ..ok
    };
    assert_eq!(
        decide(&facts(unreadable)),
        host_only(Stale::UnreadableRecord)
    );

    let rows = [
        (
            HostFacts {
                cli_version_matches: false,
                ..ok
            },
            Stale::OtherRelease,
        ),
        (
            HostFacts {
                runtime_matches: false,
                ..ok
            },
            Stale::RuntimeMoved,
        ),
        (
            HostFacts {
                launcher_matches: false,
                ..ok
            },
            Stale::LauncherChanged,
        ),
        (
            HostFacts {
                node_exists: false,
                ..ok
            },
            Stale::NodeGone,
        ),
        (
            HostFacts {
                files_exist: false,
                ..ok
            },
            Stale::FilesMissing,
        ),
        (
            HostFacts {
                manifests_ok: false,
                ..ok
            },
            Stale::ManifestMissing,
        ),
        (
            HostFacts {
                new_browser: true,
                ..ok
            },
            Stale::NewBrowser,
        ),
    ];
    for (host, why) in rows {
        assert_eq!(decide(&facts(host)), host_only(why), "{host:?}");
    }
}

#[test]
fn uninstall_sticks_whatever_else_is_stale() {
    for host in [
        HostFacts::up_to_date(),
        HostFacts {
            record: RecordState::Missing,
            ..HostFacts::up_to_date()
        },
    ] {
        let off = Facts {
            turned_off_by_user: true,
            extension_connected: true,
            ..facts(host)
        };
        assert_eq!(decide(&off), Decision::Skip(Skip::TurnedOffByUser));
    }
}

#[test]
fn the_mcp_server_is_added_once_after_the_extension_connected() {
    let ok = HostFacts::up_to_date();
    // Never connected: sessions carry no browser tools.
    assert_eq!(decide(&facts(ok)), Decision::UpToDate);
    let connected = Facts {
        extension_connected: true,
        ..facts(ok)
    };
    assert_eq!(
        decide(&connected),
        Decision::Do(Plan {
            host: None,
            mcp: true,
        })
    );
    // Dealt with once (added, kept a custom entry, or declined): never again,
    // so an entry the user removed stays removed.
    let dealt_with = Facts {
        mcp_dealt_with: true,
        ..connected
    };
    assert_eq!(decide(&dealt_with), Decision::UpToDate);
    // Both at once, after an update.
    let both = Facts {
        host: HostFacts {
            cli_version_matches: false,
            ..ok
        },
        ..connected
    };
    assert_eq!(
        decide(&both),
        Decision::Do(Plan {
            host: Some(Stale::OtherRelease),
            mcp: true,
        })
    );
}

fn env(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<OsString> + use<> {
    let pairs: Vec<(String, OsString)> = pairs
        .iter()
        .map(|(name, value)| (name.to_string(), OsString::from(value)))
        .collect();
    move |name| {
        pairs
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.clone())
    }
}

#[test]
fn the_switch_ci_and_the_sandbox_turn_it_off() {
    assert_eq!(switched_off(env(&[])), None);
    for value in ["0", "false", "OFF", "no", " 0 "] {
        assert_eq!(
            switched_off(env(&[(SWITCH_ENV_VAR, value)])),
            Some(Skip::SwitchedOff),
            "{value}"
        );
    }
    assert_eq!(switched_off(env(&[(SWITCH_ENV_VAR, "1")])), None);
    assert_eq!(switched_off(env(&[(SWITCH_ENV_VAR, "")])), None);
    assert_eq!(switched_off(env(&[("CI", "true")])), Some(Skip::Ci));
    assert_eq!(switched_off(env(&[("CI", "1")])), Some(Skip::Ci));
    assert_eq!(switched_off(env(&[("CI", "false")])), None);
    assert_eq!(switched_off(env(&[("CI", "")])), None);
    assert_eq!(
        switched_off(env(&[("CODEX_SANDBOX", "seatbelt")])),
        Some(Skip::Sandbox)
    );
    // The switch wins over the other reasons, so the log names it.
    assert_eq!(
        switched_off(env(&[("CI", "1"), (SWITCH_ENV_VAR, "0")])),
        Some(Skip::SwitchedOff)
    );
}

/// A home with an install record as the script writes it, and the files it names.
struct Installed {
    _root: tempfile::TempDir,
    home: PathBuf,
    expected: Expected,
    manifest: PathBuf,
    data_dir: PathBuf,
}

fn installed() -> Installed {
    let root = tempfile::tempdir().expect("tempdir");
    let root_path = root.path().canonicalize().expect("canonical");
    let home = root_path.join("home");
    let browser = home.join("browser");
    std::fs::create_dir_all(&browser).expect("mkdir");
    let wrapper = browser.join("native-host");
    std::fs::write(&wrapper, "#!/bin/sh\n").expect("write");
    let script = root_path.join("runtime/agent-runtime/bin/unieai-browser.mjs");
    std::fs::create_dir_all(script.parent().expect("parent")).expect("mkdir");
    std::fs::write(&script, "").expect("write");
    let node = root_path.join("node");
    std::fs::write(&node, "").expect("write");
    let profile = root_path.join("profile/NativeMessagingHosts");
    std::fs::create_dir_all(&profile).expect("mkdir");
    let manifest = profile.join("com.unieai.code_browser.json");
    std::fs::write(
        &manifest,
        serde_json::json!({ "name": "com.unieai.code_browser", "path": wrapper }).to_string(),
    )
    .expect("write");
    let data_dir = root_path.join("Library/Application Support/Microsoft Edge");
    let record = serde_json::json!({
        "version": "0.1.0",
        "cliVersion": CLI_VERSION,
        "cliGiven": "/opt/unieai/codex",
        "nodePath": node,
        "binPath": script,
        "wrapper": wrapper,
        "manifests": [{ "browser": "custom", "path": manifest, "createdDir": false }],
        "browserDirs": [{ "browser": "Edge", "dataDir": data_dir, "present": false }],
    });
    std::fs::write(browser.join("install.json"), record.to_string()).expect("write");
    let expected = Expected {
        cli_version: CLI_VERSION.to_string(),
        script,
        launcher: Some("/opt/unieai/codex".to_string()),
    };
    Installed {
        _root: root,
        home,
        expected,
        manifest,
        data_dir,
    }
}

#[test]
fn the_check_reads_the_record_against_the_files_it_names() {
    let fixture = installed();
    let check = |expected: &Expected| decide(&gather(&fixture.home, expected));
    assert_eq!(check(&fixture.expected), Decision::UpToDate);

    // An update: another release, another copy of the runtime, another launcher.
    assert_eq!(
        check(&Expected {
            cli_version: "9.9.9".to_string(),
            ..fixture.expected.clone()
        }),
        host_only(Stale::OtherRelease)
    );
    assert_eq!(
        check(&Expected {
            script: fixture.home.join("elsewhere.mjs"),
            ..fixture.expected.clone()
        }),
        host_only(Stale::RuntimeMoved)
    );
    assert_eq!(
        check(&Expected {
            launcher: Some("/usr/local/bin/unieai".to_string()),
            ..fixture.expected.clone()
        }),
        host_only(Stale::LauncherChanged)
    );
    // A launcher the user named is theirs to keep in step.
    assert_eq!(
        check(&Expected {
            launcher: None,
            ..fixture.expected.clone()
        }),
        Decision::UpToDate
    );

    // A browser installed since: its data directory appeared.
    std::fs::create_dir_all(&fixture.data_dir).expect("mkdir");
    assert_eq!(check(&fixture.expected), host_only(Stale::NewBrowser));
    std::fs::remove_dir_all(&fixture.data_dir).expect("rmdir");

    // A manifest that names another wrapper, then none at all.
    std::fs::write(&fixture.manifest, r#"{"path":"/elsewhere/native-host"}"#).expect("write");
    assert_eq!(check(&fixture.expected), host_only(Stale::ManifestMissing));
    std::fs::remove_file(&fixture.manifest).expect("rm");
    assert_eq!(check(&fixture.expected), host_only(Stale::ManifestMissing));

    // The wrapper gone.
    std::fs::remove_file(fixture.home.join("browser/native-host")).expect("rm");
    assert_eq!(check(&fixture.expected), host_only(Stale::FilesMissing));

    // A record that is not JSON, then none.
    let record = fixture.home.join("browser/install.json");
    std::fs::write(&record, "{").expect("write");
    assert_eq!(check(&fixture.expected), host_only(Stale::UnreadableRecord));
    std::fs::remove_file(&record).expect("rm");
    assert_eq!(check(&fixture.expected), host_only(Stale::NotInstalled));
}

#[test]
fn the_markers_decide_uninstall_and_the_mcp_server() {
    let fixture = installed();
    let browser = fixture.home.join("browser");
    std::fs::write(browser.join(CONNECTED_FILE), "{}").expect("write");
    assert_eq!(
        decide(&gather(&fixture.home, &fixture.expected)),
        Decision::Do(Plan {
            host: None,
            mcp: true,
        })
    );
    record_mcp_state(&fixture.home, "added").expect("record");
    let state: serde_json::Value =
        serde_json::from_slice(&std::fs::read(browser.join(MCP_STATE_FILE)).expect("read"))
            .expect("json");
    assert_eq!(state["state"], "added");
    assert_eq!(
        decide(&gather(&fixture.home, &fixture.expected)),
        Decision::UpToDate
    );
    std::fs::write(browser.join(DISABLED_FILE), "{}").expect("write");
    assert_eq!(
        decide(&gather(&fixture.home, &fixture.expected)),
        Decision::Skip(Skip::TurnedOffByUser)
    );
}

#[tokio::test]
async fn one_install_at_a_time_and_a_dead_holder_does_not_block_forever() {
    let root = tempfile::tempdir().expect("tempdir");
    let home = root.path();
    let first = InstallLock::acquire(home, Duration::ZERO)
        .await
        .expect("free");
    assert!(
        InstallLock::acquire(home, Duration::from_millis(250))
            .await
            .is_none(),
        "held"
    );
    drop(first);
    let again = InstallLock::acquire(home, Duration::ZERO)
        .await
        .expect("free again");
    // Left behind by a process that died: taken over once it is old enough.
    std::mem::forget(again);
    let lock = browser_file(home, LOCK_FILE);
    std::fs::File::options()
        .write(true)
        .open(&lock)
        .expect("open")
        .set_modified(SystemTime::now() - LOCK_STALE - Duration::from_secs(1))
        .expect("age it");
    let taken = InstallLock::acquire(home, Duration::ZERO)
        .await
        .expect("taken over");
    drop(taken);
    assert!(!lock.exists(), "released");
}

#[tokio::test]
async fn the_automatic_mcp_step_keeps_a_custom_entry_and_records_it() -> anyhow::Result<()> {
    let home = tempfile::tempdir()?;
    let config = home.path().join("config.toml");
    let custom = "[mcp_servers.unieai_browser]\n\
                  command = \"node\"\n\
                  args = [\"/src/agent-runtime/bin/unieai-browser.mjs\", \"mcp\"]\n";
    std::fs::write(&config, custom)?;
    let line = super::super::register_mcp_server_recorded(home.path(), "unieai").await?;
    assert!(line.contains("left it as it is"), "{line}");
    assert_eq!(std::fs::read_to_string(&config)?, custom);
    let state: serde_json::Value =
        serde_json::from_slice(&std::fs::read(browser_file(home.path(), MCP_STATE_FILE))?)?;
    assert_eq!(state["state"], "kept");

    let fresh = tempfile::tempdir()?;
    let line = super::super::register_mcp_server_recorded(fresh.path(), "unieai").await?;
    assert!(line.starts_with("Added MCP server"), "{line}");
    let state: serde_json::Value =
        serde_json::from_slice(&std::fs::read(browser_file(fresh.path(), MCP_STATE_FILE))?)?;
    assert_eq!(state["state"], "added");
    Ok(())
}

#[test]
fn a_home_that_cannot_be_written_is_skipped() {
    let root = tempfile::tempdir().expect("tempdir");
    // Not created yet: the nearest directory above decides.
    assert!(writable(&root.path().join("not-yet/.unieai")));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let locked = root.path().join("locked");
        std::fs::create_dir(&locked).expect("mkdir");
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o500)).expect("chmod");
        // root can write anywhere; the check is only meaningful for others.
        // SAFETY: geteuid has no preconditions.
        if unsafe { libc::geteuid() } != 0 {
            assert!(!writable(&locked.join(".unieai")));
        }
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o700)).expect("chmod");
    }
}

#[test]
fn a_start_registers_only_a_home_that_asked_for_the_bridge() {
    let home = tempfile::tempdir().expect("tempdir");
    assert!(!opted_in(home.path(), None));
    assert!(!opted_in(home.path(), Some(OsString::new())));
    assert!(opted_in(home.path(), Some(OsString::from("1"))));
    std::fs::create_dir_all(home.path().join("browser")).expect("browser dir");
    std::fs::write(home.path().join("browser").join(RECORD_FILE), "{}").expect("record");
    assert!(opted_in(home.path(), None));
}
