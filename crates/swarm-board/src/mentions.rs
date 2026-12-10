//! `@name`, `@name-N` groups and `@all`.
//!
//! The rules an agent sees in its skill are exact, so the parser is too: an `@` counts only at a
//! word start, the name must be followed by something that is not a name character, and matching is
//! case-insensitive. `@parser` of a group named `parser-1` `parser-2` addresses the whole group, and
//! `@all` counts as naming everyone.

/// The broadcast name.
pub const ALL_NAME: &str = "all";

/// Names that come back from one text, in the order the roster lists them.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Mentions {
    /// Members named directly, by name or by the prefix of a numbered group.
    pub direct: Vec<String>,
    /// Whether the text carries `@all`.
    pub all: bool,
}

fn name_rune(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '-'
}

/// Whether `lower_text` names `lower_name`, with an `@` at a word start and no name character after.
fn named_token(lower_text: &str, lower_name: &str) -> bool {
    if lower_name.is_empty() {
        return false;
    }
    let mut from = 0;
    while let Some(offset) = lower_text[from..].find('@') {
        let at = from + offset;
        if at > 0 {
            let before = lower_text[..at].chars().next_back().unwrap_or(' ');
            if name_rune(before) {
                from = at + 1;
                continue;
            }
        }
        if let Some(after) = lower_text[at + 1..].strip_prefix(lower_name) {
            match after.chars().next() {
                None => return true,
                Some(c) if !name_rune(c) => return true,
                _ => {}
            }
        }
        from = at + 1;
    }
    false
}

/// `lower_name` without its `-N` suffix, when it has one.
fn group_prefix(lower_name: &str) -> Option<&str> {
    let (prefix, digits) = lower_name.rsplit_once('-')?;
    if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
        Some(prefix)
    } else {
        None
    }
}

/// Whether `text` names `name`: by name, by the prefix of a numbered group, or through `@all`.
pub fn mentions(text: &str, name: &str) -> bool {
    let lower_text = text.to_lowercase();
    let lower_name = name.to_lowercase();
    named(lower_text.as_str(), lower_name.as_str())
}

fn named(lower_text: &str, lower_name: &str) -> bool {
    if named_token(lower_text, lower_name) {
        return true;
    }
    if let Some(prefix) = group_prefix(lower_name) {
        if named_token(lower_text, prefix) {
            return true;
        }
    }
    named_token(lower_text, ALL_NAME)
}

/// The names one text calls on, out of `names`.
pub fn mentions_of(text: &str, names: &[String]) -> Mentions {
    let lower_text = text.to_lowercase();
    let mut found = Mentions::default();
    for name in names {
        let lower_name = name.to_lowercase();
        if lower_name != ALL_NAME && named_token(&lower_text, &lower_name) {
            found.direct.push(name.clone());
        }
    }
    for name in names {
        let lower_name = name.to_lowercase();
        if lower_name == ALL_NAME || !lower_name.contains('-') {
            continue;
        }
        if let Some(prefix) = group_prefix(&lower_name) {
            if named_token(&lower_text, prefix) && !found.direct.iter().any(|n| n == name) {
                found.direct.push(name.clone());
            }
        }
    }
    found.all = named_token(&lower_text, ALL_NAME);
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn a_name_counts_at_a_word_start_and_not_inside_one() {
        assert!(mentions("@parser take this", "parser"));
        assert!(mentions("hand it to @parser.", "parser"));
        assert!(mentions("@PARSER", "parser"));
        assert!(!mentions("mail me at me@parser.example", "parser"));
        assert!(!mentions("@parserx", "parser"));
        assert!(!mentions("x@parser", "parser"));
        assert!(!mentions("@parser-2", "parser"));
    }

    #[test]
    fn the_group_prefix_addresses_every_copy() {
        assert!(mentions("@parser the lexer is yours", "parser-2"));
        assert!(mentions("@parser-2 directly", "parser-2"));
        assert!(!mentions("@parse the lexer", "parser-2"));
        assert!(!mentions("@parser-20", "parser-2"));
    }

    #[test]
    fn all_names_everyone_and_is_reported_separately() {
        assert!(mentions("@all a rule for everyone", "verifier"));
        let found = mentions_of("@all and @parser", &names(&["parser", "verifier"]));
        assert!(found.all);
        assert_eq!(found.direct, names(&["parser"]));
    }

    #[test]
    fn reconciliation_reports_direct_names_in_roster_order() {
        let roster = names(&["verifier", "parser", "monitor"]);
        let found = mentions_of("@monitor #4 needs a check, @parser look", &roster);
        assert_eq!(found.direct, names(&["parser", "monitor"]));
        assert!(!found.all);
    }

    #[test]
    fn a_numbered_group_is_named_once_however_it_is_called() {
        let roster = names(&["parser-1", "parser-2", "docs"]);
        let by_prefix = mentions_of("@parser go", &roster);
        assert_eq!(by_prefix.direct, names(&["parser-1", "parser-2"]));
        let by_copy = mentions_of("@parser-2 go", &roster);
        assert_eq!(by_copy.direct, names(&["parser-2"]));
    }

    #[test]
    fn the_at_inside_a_word_is_not_a_mention_but_a_paths_at_is() {
        // Name characters before the @ keep it from counting.
        assert!(!mentions("user_@name", "name"));
        assert!(!mentions("a-b@c", "c"));
        // A slash is not a name character, so a path does name its member. The board is built this
        // way too: what matters is that both sides agree, not that it reads well in a path.
        assert!(mentions("node_modules/@types/x", "types"));
    }
}
