// Copyright (c) 2026 UnieAI. All rights reserved.
//! `unieai cloud` — projects moved to the user's Rabi workspace: where they
//! stand, and bringing a result back. Moving one starts in its conversation,
//! with `/cloud`.

use anyhow::Context;
use codex_core::config::find_codex_home;
use codex_tui::UacRemoteControl;

#[derive(Debug, clap::Parser)]
#[command(
    after_help = "Status: preview. UnieAI Code's side is ready. Rabi (rabi.unieai.com) has not opened it yet; until it does, `/cloud` says so and sends nothing."
)]
pub struct CloudCommand {
    #[command(subcommand)]
    subcommand: Option<CloudSubcommand>,
}

#[derive(Debug, clap::Subcommand)]
enum CloudSubcommand {
    /// List what was moved from this computer, and where it is (the default).
    Status(MoveArgs),

    /// Bring the work done in the cloud back to this project as a new branch.
    Pull(MoveArgs),
}

#[derive(Debug, Default, clap::Args)]
struct MoveArgs {
    /// The move's id, as `unieai cloud status` lists it (default: this project's latest).
    move_id: Option<String>,
}

impl CloudCommand {
    /// The words the server reads, as after `/cloud`.
    fn text(&self) -> String {
        let (verb, args) = match &self.subcommand {
            None => ("status", None),
            Some(CloudSubcommand::Status(args)) => ("status", args.move_id.as_deref()),
            Some(CloudSubcommand::Pull(args)) => ("pull", args.move_id.as_deref()),
        };
        format!("{verb} {}", args.unwrap_or_default())
            .trim_end()
            .to_string()
    }
}

pub async fn run(command: CloudCommand) -> anyhow::Result<()> {
    let codex_home = find_codex_home().context("failed to resolve CODEX_HOME")?;
    let cwd = std::env::current_dir().context("failed to read the current directory")?;
    let server = UacRemoteControl::connect(&codex_home)
        .await
        .map_err(anyhow::Error::msg)?;
    let lines = server
        .cloud(&cwd.to_string_lossy(), &command.text())
        .await
        .map_err(anyhow::Error::msg)?;
    for line in lines {
        println!("{line}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;
    use pretty_assertions::assert_eq;

    #[test]
    fn the_words_sent_are_those_of_the_slash_command() {
        let text = |args: &[&str]| {
            CloudCommand::try_parse_from(std::iter::once(&"cloud").chain(args))
                .map(|command| command.text())
        };
        assert_eq!(text(&[]).unwrap(), "status");
        assert_eq!(text(&["pull"]).unwrap(), "pull");
        assert_eq!(text(&["pull", "abc"]).unwrap(), "pull abc");
        assert!(text(&["send"]).is_err());
    }
}
