//! `kepler-mcp`: a stdio MCP server that drives Kepler through its API. One tool per operation of
//! `contracts/openapi.json`, signed with the session of the person who starts it. It opens no port.

pub mod catalog;
pub mod client;
pub mod server;

pub use client::{AuthSource, Client, Config};
pub use server::Server;
