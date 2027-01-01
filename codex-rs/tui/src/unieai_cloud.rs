// Copyright (c) 2026 UnieAI. All rights reserved.
//! `/cloud` and `unieai cloud`: move this conversation and its project to the
//! user's Rabi workspace, and bring the result back as a branch.
//!
//! The uac server does all of it (agent-runtime/src/unieai-cloud); this asks
//! and shows the lines it answers with.

use crate::unieai_remote::UacRemoteControl;
use crate::unieai_remote::call;
use codex_app_server_client::AppServerRequestHandle;
use ratatui::style::Stylize;
use ratatui::text::Line;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;

const RUN_METHOD: &str = "unieai/cloud/run";
pub(crate) const ONLY_UAC: &str = "Moving to the cloud works on the Rabi Harness engine only.";

#[derive(Deserialize)]
struct Answer {
    lines: Vec<String>,
}

fn lines_of(answer: Value) -> Result<Vec<String>, String> {
    serde_json::from_value::<Answer>(answer)
        .map(|answer| answer.lines)
        .map_err(|err| format!("unexpected answer: {err}"))
}

/// What to say while the answer is on its way; `None` when it comes at once.
pub(crate) fn waiting_message(text: &str) -> Option<&'static str> {
    match text.split_whitespace().next() {
        Some("send") => Some("Packing and sending the project and this conversation…"),
        Some("pull") => Some("Bringing the result back from the cloud…"),
        _ => None,
    }
}

/// `/cloud <text>` in the conversation `thread_id`.
pub(crate) async fn run(
    request_handle: AppServerRequestHandle,
    thread_id: String,
    text: String,
) -> Result<Vec<String>, String> {
    let params = json!({ "text": text, "threadId": thread_id });
    call(&request_handle, RUN_METHOD, params)
        .await
        .and_then(lines_of)
}

/// The answer in history, under the command it answers.
pub(crate) fn history_lines(answer: &[String]) -> Vec<Line<'static>> {
    std::iter::once(Line::from("/cloud".magenta()))
        .chain(answer.iter().map(|line| Line::from(format!("  {line}"))))
        .collect()
}

impl UacRemoteControl {
    /// `unieai cloud <text>`, for the project at `cwd`.
    pub async fn cloud(&self, cwd: &str, text: &str) -> Result<Vec<String>, String> {
        self.call(RUN_METHOD, json!({ "text": text, "cwd": cwd }))
            .await
            .and_then(lines_of)
    }
}

#[cfg(test)]
#[path = "unieai_cloud_tests.rs"]
mod tests;
