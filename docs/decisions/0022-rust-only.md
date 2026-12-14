# 0022: Kepler ends as Rust only

- **Status:** Accepted
- **Date:** 2026-12-14

## Context

The owner's instruction: the final target is Rust only, without losing anything the product does
today, the web included. Decisions 0001 and 0002 already said the control plane is the only backend
and the client owns presentation. That never happened: what runs on the owner's machine is the React
interface served by a Node server with its own state file and its own users.

Measured on 2026-12-14, product lines without tests, after removing unreachable code: about 113,000
reached by the web client and the Node server, about 65,000 reached only by Electron (Convex
included), about 31,000 of Rust. The Node server declares 277 routes, the control plane 105, and 20
have the same path.

## Decision

The final product is one Rust process that serves the API and the interface, with one database. The
interface is written in Rust, compiled to WebAssembly for the web and shown in the system webview on
the desktop. No Node, pnpm, Electron or Convex remains.

The way there is incremental:

1. New endpoints are written in Rust. The Node server only receives fixes.
2. The control plane serves the built interface and forwards to Node the routes it does not have yet.
3. Routes move family by family. A family moves with tests that compare the two answers, and its Node
   code is deleted in the same change.
4. Screens move to Rust once their endpoints are in Rust.

## Consequences

- Two languages and two processes stay until step 4 ends. Each step leaves a working product.
- Moving persisted state from the Node SQLite file to PostgreSQL follows decision 0019: a backup and
  the owner's word before anything is destroyed.
- Terminal, code editor, graph canvas and rich text rest on JavaScript libraries today. Whether they
  stay behind interop or are replaced is decided when their screen moves, and "Rust only" is not
  reached while they stay.
- Choosing the Rust interface framework adds dependencies and needs a measured spike first. Dioxus is
  the candidate: web and desktop from one code base, with its native renderer still experimental.
