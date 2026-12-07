//! MD Editor Plus for Zed.
//!
//! Zed extensions cannot show a custom editor or a webview, so the editor itself runs in its
//! own window. This extension only starts the companion host as a Markdown language server.
//! The host is not bundled (Zed's registry rules forbid bundling a language server): it is
//! found in the user's environment, the way the docs ask for.
//!
//! Where the host comes from, first match wins:
//!   1. `lsp.md-editor-plus-lsp.binary.path` in Zed settings, run as given.
//!   2. `lsp.md-editor-plus-lsp.settings.host_path`, a path to `md-editor-plus-zed.js`,
//!      run through Zed's own Node.js.
//!   3. `md-editor-plus-zed` on the PATH (from `npm link`), run directly as a command. It is
//!      either the script itself (with a `#!/usr/bin/env node` line) or a shim from a version
//!      manager such as mise or asdf, which hands off to the real script. Running it directly,
//!      rather than through Zed's Node.js, is what makes shims work: a shim is not JavaScript.
//!      The worktree's shell environment is passed, so the script's `node` comes from that PATH.

use zed_extension_api::{self as zed, serde_json, settings::LspSettings, LanguageServerId, Result};

const SERVER_ID: &str = "md-editor-plus-lsp";
const HOST_COMMAND: &str = "md-editor-plus-zed";
const LSP_FLAG: &str = "--lsp";

const NOT_FOUND: &str = "MD Editor Plus: the host `md-editor-plus-zed` was not found. \
Install it (git clone https://github.com/aviranrevach/md-editor-plus, then `npm install`, \
`npm run compile` and `npm link`), or set \
`lsp.md-editor-plus-lsp.settings.host_path` to the full path of bin/md-editor-plus-zed.js. \
See docs/zed.md.";

struct MdEditorPlusExtension;

/// The `host_path` string from `lsp.md-editor-plus-lsp.settings`, if the user set one.
fn host_path_setting(settings: &Option<serde_json::Value>) -> Option<String> {
    settings
        .as_ref()?
        .get("host_path")?
        .as_str()
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(str::to_string)
}

/// How to start the host when no binary override is set.
#[derive(Debug, PartialEq, Eq)]
enum HostLaunch {
    /// A path to `md-editor-plus-zed.js`, run through Zed's own Node.js.
    NodeScript(String),
    /// A command found on the PATH (the script or a version manager shim), run directly.
    Executable(String),
}

/// Picks the host from the `host_path` setting, else from the PATH lookup.
/// `which` is only called when `host_path` is not set.
fn choose_host(
    host_path: Option<String>,
    which: impl FnOnce() -> Option<String>,
) -> Result<HostLaunch> {
    if let Some(path) = host_path {
        return Ok(HostLaunch::NodeScript(path));
    }
    which()
        .map(HostLaunch::Executable)
        .ok_or_else(|| NOT_FOUND.to_string())
}

impl zed::Extension for MdEditorPlusExtension {
    fn new() -> Self {
        MdEditorPlusExtension
    }

    fn language_server_command(
        &mut self,
        language_server_id: &LanguageServerId,
        worktree: &zed::Worktree,
    ) -> Result<zed::Command> {
        let settings = LspSettings::for_worktree(SERVER_ID, worktree).ok();
        let env = worktree.shell_env();

        // 1. An explicit binary in the user's settings wins.
        if let Some(binary) = settings.as_ref().and_then(|s| s.binary.as_ref()) {
            if let Some(path) = binary.path.clone() {
                return Ok(zed::Command {
                    command: path,
                    args: binary
                        .arguments
                        .clone()
                        .unwrap_or_else(|| vec![LSP_FLAG.to_string()]),
                    env,
                });
            }
        }

        let _ = language_server_id; // one server per extension; the id is always SERVER_ID
        let host_path = settings
            .as_ref()
            .and_then(|s| host_path_setting(&s.settings));
        match choose_host(host_path, || worktree.which(HOST_COMMAND))? {
            // 2. A script path from the settings, run through the Node.js that Zed manages.
            HostLaunch::NodeScript(script) => Ok(zed::Command {
                command: zed::node_binary_path()?,
                args: vec![script, LSP_FLAG.to_string()],
                env,
            }),
            // 3. The command on the PATH, run as is: it may be a shim, not a JavaScript file.
            HostLaunch::Executable(command) => Ok(zed::Command {
                command,
                args: vec![LSP_FLAG.to_string()],
                env,
            }),
        }
    }
}

zed::register_extension!(MdEditorPlusExtension);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_path_setting_wins_and_runs_through_node() {
        let launch = choose_host(Some("/src/bin/md-editor-plus-zed.js".into()), || {
            panic!("the PATH is not searched when host_path is set")
        });
        assert_eq!(
            launch,
            Ok(HostLaunch::NodeScript(
                "/src/bin/md-editor-plus-zed.js".into()
            ))
        );
    }

    #[test]
    fn command_on_path_runs_directly() {
        let shim = "/home/you/.local/share/mise/shims/md-editor-plus-zed";
        let launch = choose_host(None, || Some(shim.into()));
        assert_eq!(launch, Ok(HostLaunch::Executable(shim.into())));
    }

    #[test]
    fn nothing_found_reports_how_to_install() {
        assert_eq!(choose_host(None, || None), Err(NOT_FOUND.to_string()));
    }

    #[test]
    fn blank_host_path_is_ignored() {
        let settings = Some(serde_json::json!({ "host_path": "  " }));
        assert_eq!(host_path_setting(&settings), None);
    }
}
