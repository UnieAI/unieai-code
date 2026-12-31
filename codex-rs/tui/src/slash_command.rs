use strum::IntoEnumIterator;
use strum_macros::AsRefStr;
use strum_macros::EnumIter;
use strum_macros::EnumString;
use strum_macros::IntoStaticStr;

/// Commands that can be invoked by starting a message with a leading slash.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Hash, EnumString, EnumIter, AsRefStr, IntoStaticStr,
)]
#[strum(serialize_all = "kebab-case")]
pub enum SlashCommand {
    // DO NOT ALPHA-SORT! Enum order is presentation order in the popup, so
    // more frequently used commands should be listed first.
    Model,
    Presets,
    Daybreak,
    Ide,
    Permissions,
    Keymap,
    Vim,
    #[strum(serialize = "setup-default-sandbox")]
    ElevateSandbox,
    Experimental,
    #[strum(to_string = "approve")]
    AutoReview,
    Memories,
    Skills,
    Import,
    Hooks,
    Review,
    Rename,
    New,
    Archive,
    Delete,
    Resume,
    Fork,
    Worktree,
    App,
    Init,
    Compact,
    /// What is using the context window (uac engine).
    Context,
    /// Watch, steer and approve this session from a phone or browser (uac).
    RemoteControl,
    Config,
    Recap,
    Plan,
    Voice,
    Goal,
    /// Repeat a prompt on an interval, or let the model pace it (uac only).
    Loop,
    Persistent,
    Agents,
    /// This session's subagents and the commands left running; `/ps` too.
    #[strum(to_string = "tasks", serialize = "ps")]
    Tasks,
    Dot,
    Side,
    Btw,
    Copy,
    Export,
    Raw,
    Tui,
    Diff,
    Mention,
    Status,
    Daemon,
    /// Choose the agent engine for new sessions: `/engine [codex|rabi]`.
    Engine,
    #[strum(to_string = "rc", serialize = "remote")]
    Rc,
    Warnings,
    Cd,
    #[strum(to_string = "pwd", serialize = "cwd")]
    Pwd,
    Usage,
    DebugConfig,
    Title,
    Statusline,
    Theme,
    #[strum(to_string = "pets", serialize = "pet")]
    Pets,
    Mcp,
    Apps,
    Plugins,
    Logout,
    Quit,
    Exit,
    Feedback,
    Rollout,
    #[strum(to_string = "stop", serialize = "clean")]
    Stop,
    Clear,
    TestApproval,
    #[strum(serialize = "subagents")]
    MultiAgents,
    /// Browse other UnieAI Code sessions on this machine.
    Peers,
    /// Message another session: `/peer <handle> <message>`.
    Peer,
    // Debugging commands.
    #[strum(serialize = "debug-m-drop")]
    MemoryDrop,
    #[strum(serialize = "debug-m-update")]
    MemoryUpdate,
}

/// What decides whether a command is "coming soon" in this session. The
/// default marks nothing but `/app`, which is upstream's behavior otherwise.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct ComingSoonContext {
    /// The session runs on the uac engine, which does not serve every
    /// app-server feature the codex engine does.
    pub(crate) uac_engine: bool,
    /// The model provider is not OpenAI's, so OpenAI-hosted services
    /// (Realtime voice, ChatGPT apps) have nothing to answer them.
    pub(crate) no_openai_services: bool,
    /// `/feedback` would upload to OpenAI's Sentry: no `[feedback]
    /// webhook_url` routes it to UnieAI.
    pub(crate) feedback_to_openai: bool,
    /// No Remote Control relay is configured, and UnieAI's hosted one is not
    /// live yet, so `/remote-control` could only answer with an error.
    pub(crate) no_remote_relay: bool,
}

enum DuringTask {
    Run,
    Queue,
    Disable,
}

impl SlashCommand {
    /// Whether this command is left out of the popup, the palette and the
    /// tooltips because it does not work in this session. Typed in full it is
    /// still found, so the user gets a reason instead of "unknown command".
    pub(crate) fn hidden(self, context: ComingSoonContext) -> bool {
        self.coming_soon(context)
            // Still runs when typed: the server knows whether a relay answers.
            || (self == SlashCommand::RemoteControl && context.no_remote_relay)
    }

    /// Whether this command is answered with a notice instead of running.
    pub(crate) fn coming_soon(self, context: ComingSoonContext) -> bool {
        match self {
            // Hands the session to the Codex desktop app (`codex://`), which
            // cannot see sessions in the UnieAI home.
            SlashCommand::App => true,
            // `/rc` pairs the local background server with OpenAI's remote
            // control service; UnieAI serves remote control via /remote-control.
            // Dot is a conversation OpenAI hosts.
            SlashCommand::Voice | SlashCommand::Apps | SlashCommand::Rc | SlashCommand::Dot => {
                context.no_openai_services
            }
            SlashCommand::Feedback => context.feedback_to_openai,
            // uac rejects review/start, cannot inject a side conversation
            // into a fork, keeps its own memory, and applies no collaboration
            // mode; it runs neither codex hooks nor plugins, and its approvals
            // produce no auto-review denials to approve. Persistent mode is the
            // codex engine's own goal loop.
            SlashCommand::Review
            | SlashCommand::Side
            | SlashCommand::Btw
            | SlashCommand::Memories
            | SlashCommand::Plan
            | SlashCommand::Hooks
            | SlashCommand::Plugins
            | SlashCommand::AutoReview
            | SlashCommand::Persistent => context.uac_engine,
            // Served by uac itself; on the codex engine dispatch says to
            // switch with /engine, which is not "coming soon".
            SlashCommand::RemoteControl => false,
            // A Studio account gets the UnieAI plan panel on either engine.
            SlashCommand::Usage => false,
            // Subagents and background commands, served on both engines.
            SlashCommand::Tasks => false,
            _ => false,
        }
    }

    /// The notice shown instead of running a coming-soon command.
    pub(crate) fn coming_soon_message(self) -> String {
        format!("/{} is coming soon in UnieAI Code.", self.command())
    }

    /// User-visible description shown in the popup.
    pub fn description(self) -> &'static str {
        match self {
            SlashCommand::Config => "configure UnieAI Code preferences",
            SlashCommand::Feedback => "send logs to maintainers or save a ZIP",
            SlashCommand::New => "start a new chat during a conversation",
            SlashCommand::Init => "create an AGENTS.md file with instructions for UnieAI Code",
            SlashCommand::Compact => "summarize conversation to prevent hitting the context limit",
            SlashCommand::Context => "show what is using the context window",
            SlashCommand::RemoteControl => {
                "watch, steer and approve this session from a phone or browser"
            }
            SlashCommand::Recap => "summarize the current conversation now",
            SlashCommand::Review => "review my current changes and find issues",
            SlashCommand::Rename => "rename the current thread",
            SlashCommand::Resume => "resume a saved chat",
            SlashCommand::Archive => "archive this session",
            SlashCommand::Delete => "permanently delete this session",
            SlashCommand::Clear => "clear the terminal and start a new chat",
            SlashCommand::Fork => "fork the current chat",
            SlashCommand::Worktree => "start or continue a conversation in a new worktree",
            SlashCommand::App => "continue this session in UnieAI Code Desktop",
            SlashCommand::Quit | SlashCommand::Exit => "exit UnieAI Code",
            SlashCommand::Copy => "copy last response as markdown",
            SlashCommand::Export => "export the conversation as markdown",
            SlashCommand::Raw => "toggle raw scrollback mode for copy-friendly terminal selection",
            SlashCommand::Tui => "choose the TUI mode for the next launch",
            SlashCommand::Diff => "show git diff (including untracked files)",
            SlashCommand::Mention => "mention a file",
            SlashCommand::Skills => "use skills to improve how UnieAI Code performs specific tasks",
            SlashCommand::Import => "import setup, this project, and recent chats from Claude Code",
            SlashCommand::Hooks => "view and manage lifecycle hooks",
            SlashCommand::Daemon => "Manage the local background server",
            SlashCommand::Engine => "switch the agent engine (codex or Rabi Harness)",
            SlashCommand::Rc => "manage remote control for the local background server",
            SlashCommand::Warnings => "view retained warnings and diagnostic details",
            SlashCommand::Status => "show current session configuration and token usage",
            SlashCommand::Cd => "change the current working directory",
            SlashCommand::Pwd => "show the current working directory",
            SlashCommand::Usage if crate::analytics::member_usage_hidden() => {
                "use a usage limit reset"
            }
            SlashCommand::Usage => "view ChatGPT account analytics",
            SlashCommand::DebugConfig => "show config layers and requirement sources for debugging",
            SlashCommand::Title => "configure which items appear in the terminal title",
            SlashCommand::Statusline => "configure which items appear in the status line",
            SlashCommand::Theme => "choose a syntax highlighting theme",
            SlashCommand::Pets => "choose or hide the terminal pet",
            SlashCommand::Tasks => "list subagents and background commands; open or stop them",
            SlashCommand::Stop => "stop all background terminals",
            SlashCommand::MemoryDrop => "forget everything remembered; the next turn starts clean",
            SlashCommand::MemoryUpdate => "not implemented yet",
            SlashCommand::Model => "choose what model and reasoning effort to use",
            SlashCommand::Presets => "run or save reusable prompts and slash commands",
            SlashCommand::Daybreak => "turn Daybreak on or off",
            SlashCommand::Ide => {
                "include current selection, open files, and other context from your IDE"
            }
            SlashCommand::Plan => "switch to Plan mode",
            SlashCommand::Voice => "start or stop voice; use /voice settings to choose a voice",
            SlashCommand::Persistent => "enable persistent mode",
            SlashCommand::Goal => "set or view the goal for a long-running task",
            SlashCommand::Dot => "open your Dot conversation",
            SlashCommand::Loop => "repeat a prompt: /loop 5m <prompt>, /loop <prompt>, /loop stop",
            SlashCommand::Agents | SlashCommand::MultiAgents => {
                "switch between this session's subagents"
            }
            SlashCommand::Peers => "browse other UnieAI Code sessions on this machine",
            SlashCommand::Peer => "message another session on this machine",
            SlashCommand::Side | SlashCommand::Btw => "start a side conversation",
            SlashCommand::Permissions => "choose what UnieAI Code is allowed to do",
            SlashCommand::Keymap => "remap TUI shortcuts",
            SlashCommand::Vim => "toggle Vim mode for the composer",
            SlashCommand::ElevateSandbox => "set up elevated agent sandbox",
            SlashCommand::Experimental => "toggle experimental features",
            SlashCommand::AutoReview => "approve one retry of a recent auto-review denial",
            SlashCommand::Memories => "configure memory use and generation",
            SlashCommand::Mcp => {
                "list MCP tools; /mcp verbose, /mcp login <name> [--environment <id>], /mcp callback <url>"
            }
            SlashCommand::Apps => "manage apps",
            SlashCommand::Plugins => "browse plugins",
            SlashCommand::Logout => "log out of UnieAI Code",
            SlashCommand::Rollout => "print the rollout file path",
            SlashCommand::TestApproval => "test approval request",
        }
    }

    /// Command string without the leading '/'. Provided for compatibility with
    /// existing code that expects a method named `command()`.
    pub fn command(self) -> &'static str {
        self.into()
    }

    /// Whether this command supports inline args (for example `/review ...`).
    pub fn supports_inline_args(self) -> bool {
        matches!(
            self,
            SlashCommand::Review
                | SlashCommand::Model
                | SlashCommand::Permissions
                | SlashCommand::Title
                | SlashCommand::Statusline
                | SlashCommand::Rename
                | SlashCommand::New
                | SlashCommand::Clear
                | SlashCommand::Fork
                | SlashCommand::Plan
                | SlashCommand::Goal
                | SlashCommand::Loop
                | SlashCommand::Voice
                | SlashCommand::Ide
                | SlashCommand::Keymap
                | SlashCommand::Mcp
                | SlashCommand::Export
                | SlashCommand::Raw
                | SlashCommand::Cd
                | SlashCommand::Pwd
                | SlashCommand::Usage
                | SlashCommand::Pets
                | SlashCommand::Side
                | SlashCommand::Btw
                | SlashCommand::Resume
                | SlashCommand::Peer
                | SlashCommand::Engine
                | SlashCommand::Rc
        )
    }

    /// Whether this command remains available inside an active side conversation.
    pub fn available_in_side_conversation(self) -> bool {
        matches!(
            self,
            SlashCommand::Copy
                | SlashCommand::Archive
                | SlashCommand::Dot
                | SlashCommand::Agents
                | SlashCommand::Export
                | SlashCommand::Raw
                | SlashCommand::Diff
                | SlashCommand::Mention
                | SlashCommand::Status
                | SlashCommand::Daemon
                | SlashCommand::Rc
                | SlashCommand::Warnings
                | SlashCommand::Pwd
                | SlashCommand::Usage
                | SlashCommand::Ide
                | SlashCommand::Rename
        )
    }

    /// Switching away from a running turn requires a resumable source thread.
    pub(crate) fn switches_session(self) -> bool {
        matches!(self, Self::New | Self::Resume | Self::Clear | Self::Fork)
    }

    /// These commands start a turn or change how the next turn runs.
    pub(crate) fn queues_during_task(self) -> bool {
        matches!(self.during_task(), DuringTask::Queue)
    }

    /// Whether dispatch needs thread state to validate this command before consuming its draft.
    /// The composer must defer busy-state rejection and draft clearing for these commands.
    pub(crate) fn requires_dispatch_validation(self) -> bool {
        self.switches_session() || self.queues_during_task()
    }

    /// Commands the TUI can handle locally while disconnected from its app server.
    pub(crate) fn available_when_disconnected(self) -> bool {
        matches!(
            self,
            Self::Warnings | Self::Config | Self::Rc | Self::Feedback | Self::Quit | Self::Exit
        )
    }

    /// Commands that do not require a writable current thread. The server must still be connected.
    pub(crate) fn available_when_thread_unavailable(self) -> bool {
        matches!(
            self,
            SlashCommand::New
                | SlashCommand::Clear
                | SlashCommand::Resume
                | SlashCommand::Dot
                | SlashCommand::Agents
                | SlashCommand::MultiAgents
                | SlashCommand::Quit
                | SlashCommand::Exit
                | SlashCommand::Status
                | SlashCommand::Rc
                | SlashCommand::Warnings
                | SlashCommand::DebugConfig
                | SlashCommand::Pwd
                | SlashCommand::Rollout
                | SlashCommand::Copy
                | SlashCommand::Raw
        )
    }

    /// Whether the command can be submitted while a task is in progress.
    pub fn available_during_task(self) -> bool {
        !matches!(self.during_task(), DuringTask::Disable)
    }

    fn during_task(self) -> DuringTask {
        match self {
            SlashCommand::Compact
            | SlashCommand::Review
            | SlashCommand::Plan
            | SlashCommand::Init => DuringTask::Queue,
            SlashCommand::Worktree
            | SlashCommand::ElevateSandbox
            | SlashCommand::Import
            | SlashCommand::Cd
            | SlashCommand::Engine
            // A user turn of its own: mid-turn it would be a steer the model reads.
            | SlashCommand::Loop
            | SlashCommand::MemoryDrop
            | SlashCommand::MemoryUpdate => DuringTask::Disable,
            SlashCommand::Diff
            | SlashCommand::Archive
            | SlashCommand::Delete
            | SlashCommand::Logout
            | SlashCommand::Recap
            | SlashCommand::Export
            | SlashCommand::Clear
            | SlashCommand::Fork
            | SlashCommand::New
            | SlashCommand::Resume
            | SlashCommand::Model
            | SlashCommand::Presets
            | SlashCommand::Daybreak
            | SlashCommand::Permissions
            | SlashCommand::Keymap
            | SlashCommand::Vim
            | SlashCommand::Experimental
            | SlashCommand::Memories
            | SlashCommand::Copy
            | SlashCommand::Raw
            | SlashCommand::Tui
            | SlashCommand::Rename
            | SlashCommand::Mention
            | SlashCommand::Skills
            | SlashCommand::Hooks
            | SlashCommand::Status
            | SlashCommand::Context
            | SlashCommand::RemoteControl
            | SlashCommand::Daemon
            | SlashCommand::Rc
            | SlashCommand::Warnings
            | SlashCommand::Pwd
            | SlashCommand::Usage
            | SlashCommand::DebugConfig
            | SlashCommand::Tasks
            | SlashCommand::Stop
            | SlashCommand::App
            | SlashCommand::Goal
            | SlashCommand::Persistent
            | SlashCommand::Voice
            | SlashCommand::Mcp
            | SlashCommand::Apps
            | SlashCommand::Plugins
            | SlashCommand::Title
            | SlashCommand::Statusline
            | SlashCommand::AutoReview
            | SlashCommand::Feedback
            | SlashCommand::Ide
            | SlashCommand::Quit
            | SlashCommand::Exit
            | SlashCommand::Side
            | SlashCommand::Btw
            | SlashCommand::Rollout
            | SlashCommand::TestApproval
            | SlashCommand::Dot
            | SlashCommand::Agents
            | SlashCommand::MultiAgents
            // Both stay available mid-turn: the point of the mesh is to reach a
            // session that is already working.
            | SlashCommand::Peers
            | SlashCommand::Peer
            | SlashCommand::Config
            | SlashCommand::Theme
            | SlashCommand::Pets => DuringTask::Run,
        }
    }

    fn is_visible(self) -> bool {
        match self {
            SlashCommand::Copy => !cfg!(target_os = "android"),
            SlashCommand::App => cfg!(any(target_os = "macos", target_os = "windows")),
            SlashCommand::Voice => true,
            SlashCommand::Rollout | SlashCommand::TestApproval => cfg!(debug_assertions),
            _ => true,
        }
    }
}

/// Return all built-in commands in a Vec paired with their command string.
pub fn built_in_slash_commands() -> Vec<(&'static str, SlashCommand)> {
    SlashCommand::iter()
        .filter(|command| command.is_visible())
        .map(|c| (c.command(), c))
        .collect()
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;
    use std::str::FromStr;
    use strum::IntoEnumIterator;

    use super::ComingSoonContext;
    use super::SlashCommand;

    #[test]
    fn stop_command_is_canonical_name() {
        assert_eq!(SlashCommand::Stop.command(), "stop");
    }

    #[test]
    fn ps_is_an_alias_of_tasks() {
        assert_eq!(SlashCommand::Tasks.command(), "tasks");
        assert_eq!(SlashCommand::from_str("ps"), Ok(SlashCommand::Tasks));
        assert_eq!(SlashCommand::from_str("tasks"), Ok(SlashCommand::Tasks));
        assert!(!SlashCommand::Tasks.coming_soon(ComingSoonContext {
            uac_engine: true,
            no_openai_services: true,
            feedback_to_openai: true,
            no_remote_relay: true,
        }));
    }

    #[test]
    fn clean_alias_parses_to_stop_command() {
        assert_eq!(SlashCommand::from_str("clean"), Ok(SlashCommand::Stop));
    }

    #[test]
    fn pet_alias_parses_to_pets_command() {
        assert_eq!(SlashCommand::Pets.command(), "pets");
        assert_eq!(SlashCommand::from_str("pet"), Ok(SlashCommand::Pets));
    }

    #[test]
    fn certain_commands_are_available_during_task() {
        assert!(SlashCommand::Goal.available_during_task());
        assert!(SlashCommand::Ide.available_during_task());
        assert!(SlashCommand::Title.available_during_task());
        assert!(SlashCommand::Statusline.available_during_task());
        assert!(SlashCommand::Raw.available_during_task());
        assert!(SlashCommand::Raw.available_in_side_conversation());
        assert!(SlashCommand::Raw.supports_inline_args());
        assert!(SlashCommand::App.available_during_task());
    }

    #[test]
    fn loop_command_takes_args_and_waits_for_the_turn() {
        assert_eq!(SlashCommand::from_str("loop"), Ok(SlashCommand::Loop));
        assert!(SlashCommand::Loop.supports_inline_args());
        assert!(!SlashCommand::Loop.available_during_task());
    }

    #[test]
    fn auto_review_command_is_approve() {
        assert_eq!(SlashCommand::AutoReview.command(), "approve");
        assert_eq!(
            SlashCommand::from_str("approve"),
            Ok(SlashCommand::AutoReview)
        );
    }

    fn coming_soon_under(context: ComingSoonContext) -> Vec<&'static str> {
        SlashCommand::iter()
            .filter(|command| command.coming_soon(context))
            .map(SlashCommand::command)
            .collect()
    }

    #[test]
    fn upstream_context_marks_only_the_desktop_handoff() {
        assert_eq!(coming_soon_under(ComingSoonContext::default()), vec!["app"]);
    }

    #[test]
    fn unieai_codex_session_marks_openai_hosted_commands() {
        assert_eq!(
            coming_soon_under(ComingSoonContext {
                uac_engine: false,
                no_openai_services: true,
                feedback_to_openai: true,
                no_remote_relay: true,
            }),
            vec!["app", "voice", "dot", "rc", "apps", "feedback"]
        );
    }

    #[test]
    fn unieai_uac_session_also_marks_what_uac_does_not_serve() {
        assert_eq!(
            coming_soon_under(ComingSoonContext {
                uac_engine: true,
                no_openai_services: true,
                feedback_to_openai: false,
                no_remote_relay: true,
            }),
            vec![
                "approve",
                "memories",
                "hooks",
                "review",
                "app",
                "plan",
                "voice",
                "persistent",
                "dot",
                "side",
                "btw",
                "rc",
                "apps",
                "plugins",
            ]
        );
    }

    #[test]
    fn unieai_served_commands_are_never_coming_soon() {
        for command in [
            SlashCommand::RemoteControl,
            SlashCommand::Usage,
            SlashCommand::Tasks,
        ] {
            for uac_engine in [false, true] {
                for no_openai_services in [false, true] {
                    for feedback_to_openai in [false, true] {
                        let context = ComingSoonContext {
                            uac_engine,
                            no_openai_services,
                            feedback_to_openai,
                            no_remote_relay: true,
                        };
                        assert!(!command.coming_soon(context), "{command:?} {context:?}");
                    }
                }
            }
        }
    }

    #[test]
    fn coming_soon_message_names_the_command() {
        assert_eq!(
            SlashCommand::AutoReview.coming_soon_message(),
            "/approve is coming soon in UnieAI Code."
        );
    }

    #[test]
    fn remote_control_is_hidden_without_a_relay_but_still_runs() {
        for no_remote_relay in [false, true] {
            let context = ComingSoonContext {
                no_remote_relay,
                ..Default::default()
            };
            assert_eq!(SlashCommand::RemoteControl.hidden(context), no_remote_relay);
            assert!(!SlashCommand::RemoteControl.coming_soon(context));
        }
    }
}
