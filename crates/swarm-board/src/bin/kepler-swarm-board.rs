//! The swarm board as a stdio MCP server.
//!
//! ```text
//! kepler-swarm-board --dir <swarm dir> --agent <member name>
//! ```
//!
//! The directory and the name also come from `KEPLER_SWARM_DIR` and `KEPLER_SWARM_AGENT`, which is
//! how an engine starts a worker: arguments would put the member's name in the process list twice.

use std::path::PathBuf;
use std::process::ExitCode;

use kepler_swarm_board::{mcp, Hub, Role};

fn main() -> ExitCode {
    let mut dir: Option<PathBuf> = std::env::var_os("KEPLER_SWARM_DIR").map(PathBuf::from);
    let mut agent: Option<String> = std::env::var("KEPLER_SWARM_AGENT").ok();
    let mut role: Option<Role> = std::env::var("KEPLER_SWARM_ROLE")
        .ok()
        .and_then(|word| Role::parse(&word));

    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--dir" => match args.next() {
                Some(value) => dir = Some(PathBuf::from(value)),
                None => return usage("--dir needs a path"),
            },
            "--agent" => match args.next() {
                Some(value) => agent = Some(value),
                None => return usage("--agent needs a name"),
            },
            "--role" => match args.next().as_deref().and_then(Role::parse) {
                Some(value) => role = Some(value),
                None => return usage("--role is coordinator, worker, narrator or monitor"),
            },
            "-h" | "--help" => {
                println!(
                    "kepler-swarm-board --dir <swarm dir> --agent <member name> [--role <role>]"
                );
                return ExitCode::SUCCESS;
            }
            other => return usage(&format!("unknown argument: {other}")),
        }
    }

    let Some(dir) = dir else {
        return usage("set --dir or KEPLER_SWARM_DIR");
    };
    let Some(agent) = agent.filter(|a| !a.trim().is_empty()) else {
        return usage("set --agent or KEPLER_SWARM_AGENT");
    };

    let hub = match Hub::open(&dir) {
        Ok(hub) => hub,
        Err(error) => {
            eprintln!("kepler-swarm-board: cannot open {}: {error}", dir.display());
            return ExitCode::FAILURE;
        }
    };

    if let Some(role) = role {
        let wake = if role == Role::Coordinator {
            "working"
        } else {
            "mentions"
        };
        hub.ensure_member(&agent, role, wake);
    }

    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    match mcp::serve(&hub, &agent, stdin.lock(), stdout.lock()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("kepler-swarm-board: {error}");
            ExitCode::FAILURE
        }
    }
}

fn usage(message: &str) -> ExitCode {
    eprintln!("kepler-swarm-board: {message}");
    eprintln!("usage: kepler-swarm-board --dir <swarm dir> --agent <member name> [--role <role>]");
    ExitCode::from(2)
}
