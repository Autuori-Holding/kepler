# 0024: The owner Brain is one personal vault imported into the canonical store

- **Status:** Accepted
- **Date:** 2026-12-18

## Context

The owner keeps a personal knowledge vault outside Kepler and decided (2026-12-17) that the owner
Brain is a single Brain: that vault is transferred into Kepler and used only there. It must not
become a second personal store beside the vault, and the import must not lose frontmatter, links or
history.

## Decision

1. The owner Brain lives in `scoped_brain_entries` with scope `owner` and `owner_user_id` of the
   organization owner (see [0023](0023-scoped-brain-is-canonical.md)). There is no separate owner
   database or second store.
2. An idempotent importer copies a vault directory into the owner scope:
   - each Markdown file becomes one entry; the file's frontmatter is kept verbatim with its text
     and `[[wiki links]]`/Markdown links are stored unchanged in the entry content;
   - title comes from the frontmatter title or the first heading/filename; tags come from the
     frontmatter and are also kept in the text;
   - a stable source key (the vault-relative path) makes a second run update the same entry instead
     of creating a duplicate; unchanged files write nothing;
   - each imported revision keeps its history as entry versions with the frontmatter/body text
     preserved, and the importer prints counts of files seen, created, updated, unchanged and
     versions written, failing if the imported entry count does not match the files (note by note).
3. The importer never deletes notes from the canonical store on its own; a note removed from the
   vault is archived after an explicit owner review.
4. The external vault is kept as a read-only archive after the transfer; Kepler's owner scope is the
   Brain used from then on.

## Consequences

- One owner Brain, in the canonical store, with its metadata, links and history intact.
- A repeated import is safe and verifiable by counts.
- The importer needs no new store or file format in production; it is a one-way transfer tool.
