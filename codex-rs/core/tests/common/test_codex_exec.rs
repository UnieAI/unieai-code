use codex_login::CODEX_API_KEY_ENV_VAR;
use std::path::Path;
use tempfile::TempDir;
use wiremock::MockServer;

pub struct TestCodexExecBuilder {
    home: TempDir,
    cwd: TempDir,
}

impl TestCodexExecBuilder {
    pub fn cmd(&self) -> assert_cmd::Command {
        let mut cmd = self.cmd_without_provider();
        // These upstream suites exercise the OpenAI provider against a mock
        // server; the fork's default provider is unieai, so pin it back.
        cmd.arg("-c").arg("model_provider=\"openai\"");
        cmd
    }

    /// `cmd`, for a test that names its provider in `config.toml`: a provider
    /// given on the command line also replaces the model a resumed session saved.
    pub fn cmd_without_provider(&self) -> assert_cmd::Command {
        let mut cmd = assert_cmd::Command::new(
            codex_utils_cargo_bin::cargo_bin("codex-exec")
                .expect("should find binary for codex-exec"),
        );
        cmd.current_dir(self.cwd.path())
            // A suite can run many CLI processes. Each only needs a small runtime.
            .env("TOKIO_WORKER_THREADS", "2")
            .env("CODEX_HOME", self.home.path())
            .env("CODEX_SQLITE_HOME", self.home.path())
            .env(CODEX_API_KEY_ENV_VAR, "dummy");
        cmd
    }
    pub fn cmd_with_server(&self, server: &MockServer) -> assert_cmd::Command {
        with_server(self.cmd(), server)
    }
    pub fn cmd_with_server_without_provider(&self, server: &MockServer) -> assert_cmd::Command {
        with_server(self.cmd_without_provider(), server)
    }

    pub fn cwd_path(&self) -> &Path {
        self.cwd.path()
    }
    pub fn home_path(&self) -> &Path {
        self.home.path()
    }
}

fn with_server(mut cmd: assert_cmd::Command, server: &MockServer) -> assert_cmd::Command {
    let base = format!("{}/v1", server.uri());
    cmd.arg("-c")
        .arg(format!("openai_base_url={}", toml_string_literal(&base)));
    cmd
}

fn toml_string_literal(value: &str) -> String {
    serde_json::to_string(value).expect("serialize TOML string literal")
}

pub fn test_codex_exec() -> TestCodexExecBuilder {
    TestCodexExecBuilder {
        home: TempDir::new().expect("create temp home"),
        cwd: TempDir::new().expect("create temp cwd"),
    }
}
