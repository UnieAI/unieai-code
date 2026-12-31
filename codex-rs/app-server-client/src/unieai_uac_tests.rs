// Copyright (c) 2026 UnieAI. All rights reserved.
use super::*;
use pretty_assertions::assert_eq;
use std::path::PathBuf;

#[test]
fn uac_socket_is_distinct_from_the_daemon_socket() {
    let home = tempfile::tempdir().expect("tempdir");
    let uac = uac_socket_path(home.path());
    assert!(is_uac_socket(home.path(), &uac));
    let daemon = crate::app_server_control_socket_path(home.path()).expect("daemon socket");
    assert!(!is_uac_socket(home.path(), daemon.as_path()));
}

#[test]
fn deep_homes_get_a_short_stable_socket() {
    let deep = PathBuf::from(format!("/tmp/{}/home", "d".repeat(120)));
    let socket = uac_socket_path(&deep);
    assert!(socket.as_os_str().len() <= MAX_SOCKET_PATH_BYTES);
    assert_eq!(socket, uac_socket_path(&deep));
    assert_ne!(socket, uac_socket_path(&deep.join("other")));
    assert!(is_uac_socket(&deep, &socket));

    let shallow = PathBuf::from("/home/u/.unieai");
    assert_eq!(
        uac_socket_path(&shallow),
        PathBuf::from("/home/u/.unieai/uac/app-server.sock")
    );
}

#[test]
fn node_versions_parse_and_only_supported_ones_pass() {
    assert_eq!(parse_node_version("v22.21.1\n"), Some((22, 21, 1)));
    assert_eq!(
        parse_node_version("v27.0.0-nightly20261201"),
        Some((27, 0, 0))
    );
    assert_eq!(parse_node_version("not node"), None);
    let supported = [
        (22, 23, 2),
        (24, 22, 2),
        (24, 22, 3),
        (24, 24, 0),
        (25, 9, 0),
        (26, 13, 0),
        (26, 13, 1),
        (27, 0, 0),
    ]
    .map(agent_runtime_node_ok);
    assert_eq!(
        supported,
        [false, false, true, true, false, false, true, true]
    );
}

#[test]
fn version_manager_installs_are_searched() {
    let home = tempfile::tempdir().expect("tempdir");
    std::fs::create_dir_all(home.path().join(".nvm/versions/node/v22.21.1/bin")).expect("mkdir");
    let candidates = node_candidates(Some(home.path()));
    assert!(candidates.contains(&home.path().join(".nvm/versions/node/v22.21.1/bin/node")));
}

#[test]
fn an_old_node_gets_install_advice() {
    let home = tempfile::tempdir().expect("tempdir");
    let refusal = uac_start_refusal(
        home.path(),
        &node_too_old(Some((20, 19, 5)), /*unieai_node*/ None),
    );
    assert!(
        refusal.starts_with(
            "UnieAI Code did not start: Rabi Harness needs Node.js 24.22.3 or newer (24.x), or 26.13.1 or newer; the node on PATH is Node 20.19.5.\n"
        ),
        "{refusal}"
    );
    assert!(
        refusal.contains("\n  nvm:       nvm install 24 && nvm alias default 24\n"),
        "{refusal}"
    );
    assert!(!refusal.contains("this session runs on"), "{refusal}");
}

#[test]
fn a_server_started_by_another_release_does_not_count_as_ours() {
    let stamp = |cli_version: Option<&str>| UacServerStamp {
        pid: Some(42),
        cli_version: cli_version.map(str::to_string),
        account_id: None,
        port: None,
        token: None,
    };
    assert!(stamp_matches_this_release(Some(&stamp(Some(CLI_VERSION)))));
    assert!(!stamp_matches_this_release(Some(&stamp(Some("0.0.1")))));
    assert!(!stamp_matches_this_release(Some(&stamp(None))));
    assert!(!stamp_matches_this_release(None));
}

#[test]
fn the_stamp_is_read_from_beside_the_socket() {
    let dir = tempfile::tempdir().expect("tempdir");
    let socket = dir.path().join("app-server.sock");
    assert!(server_stamp(&socket).is_none());
    std::fs::write(
        dir.path().join("app-server.sock.json"),
        br#"{"pid":4321,"cliVersion":"0.0.29","engineVersion":"0.5.0"}"#,
    )
    .expect("write stamp");
    let stamp = server_stamp(&socket).expect("a stamp");
    assert_eq!(
        (stamp.pid, stamp.cli_version.as_deref()),
        (Some(4321), Some("0.0.29"))
    );
}

#[test]
fn a_failure_names_the_error_the_last_log_line_and_the_log() {
    let home = tempfile::tempdir().expect("tempdir");
    let log = uac_log_path(home.path());
    std::fs::create_dir_all(log.parent().expect("log dir")).expect("mkdir");
    std::fs::write(&log, "uac: starting\nrabi: no such model\n[trace] x\n").expect("write log");
    assert_eq!(
        uac_failure_details(home.path(), &std::io::Error::other("it exited")),
        format!(
            "it exited. Last log line: rabi: no such model. Log: {}",
            log.display()
        )
    );
}
