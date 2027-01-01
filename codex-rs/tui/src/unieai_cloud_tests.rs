// Copyright (c) 2026 UnieAI. All rights reserved.
use super::*;
use pretty_assertions::assert_eq;

#[test]
fn the_servers_lines_are_shown_under_the_command() {
    let answer = lines_of(json!({ "lines": ["app is in the cloud", "Open the link"] })).unwrap();
    let shown: Vec<String> = history_lines(&answer)
        .iter()
        .map(ToString::to_string)
        .collect();
    assert_eq!(
        shown,
        ["/cloud", "  app is in the cloud", "  Open the link"]
    );
    assert!(lines_of(json!({})).is_err());
}

#[test]
fn only_what_takes_a_while_says_it_is_under_way() {
    assert!(waiting_message("send finish the tests").is_some());
    assert!(waiting_message(" pull").is_some());
    assert_eq!(waiting_message(""), None);
    assert_eq!(waiting_message("status"), None);
    assert_eq!(waiting_message("sendit"), None);
}
