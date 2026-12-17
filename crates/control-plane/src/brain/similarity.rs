//! Deterministic text similarity for Brain notes.
//!
//! SimHash flags near-duplicate notes before they are stored, and a local hashed
//! bag-of-words embedding feeds PostgreSQL pgvector when the database image ships it.
//! Neither path calls an external service or needs a new dependency.

use std::collections::HashSet;

use sqlx::PgPool;

pub const SIMHASH_MAX_DISTANCE: u32 = 20;
pub const MIN_TOKEN_OVERLAP: f64 = 0.4;
pub const EMBEDDING_DIMENSIONS: usize = 384;

/// Lowercases text and splits it into Unicode alphanumeric tokens.
pub fn tokenize(text: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    for ch in text.chars() {
        if ch.is_alphanumeric() {
            for lower in ch.to_lowercase() {
                current.push(lower);
            }
        } else if !current.is_empty() {
            tokens.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

pub fn token_set(text: &str) -> HashSet<String> {
    tokenize(text).into_iter().collect()
}

fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut hash = 0xcbf29ce484222325u64;
    for byte in bytes {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

/// 64-bit SimHash over the title and content tokens.
pub fn simhash(title: &str, content: &str) -> i64 {
    let mut bits = [0i32; 64];
    for token in tokenize(title).into_iter().chain(tokenize(content)) {
        let hash = fnv1a64(token.as_bytes());
        for (bit, value) in bits.iter_mut().enumerate() {
            if (hash >> bit) & 1 == 1 {
                *value += 1;
            } else {
                *value -= 1;
            }
        }
    }
    let mut out = 0u64;
    for (bit, value) in bits.iter().enumerate() {
        if *value > 0 {
            out |= 1u64 << bit;
        }
    }
    out as i64
}

pub fn hamming_distance(a: i64, b: i64) -> u32 {
    ((a as u64) ^ (b as u64)).count_ones()
}

/// Returns `(distance, similarity)` when SimHash and lexical overlap both flag the pair.
pub fn near_duplicate_match(
    target_hash: i64,
    target_tokens: &HashSet<String>,
    candidate_hash: i64,
    candidate_tokens: &HashSet<String>,
) -> Option<(u32, f64)> {
    if target_tokens.is_empty() || candidate_tokens.is_empty() {
        return None;
    }
    let distance = hamming_distance(target_hash, candidate_hash);
    if distance > SIMHASH_MAX_DISTANCE {
        return None;
    }
    let shared = target_tokens.intersection(candidate_tokens).count();
    let min_len = target_tokens.len().min(candidate_tokens.len());
    if min_len == 0 {
        return None;
    }
    let overlap = shared as f64 / min_len as f64;
    if overlap < MIN_TOKEN_OVERLAP {
        return None;
    }
    Some((distance, 1.0 - distance as f64 / 64.0))
}

/// Deterministic 384-dimensional hashed bag-of-words embedding, L2-normalized.
pub fn embed_text(text: &str) -> Vec<f32> {
    let tokens = tokenize(text);
    let mut vector = vec![0.0f32; EMBEDDING_DIMENSIONS];
    if tokens.is_empty() {
        return vector;
    }
    let mut add_feature = |feature: &str, weight: f32| {
        let hash = fnv1a64(feature.as_bytes());
        let index = (hash % EMBEDDING_DIMENSIONS as u64) as usize;
        let sign = if (hash >> 63) & 1 == 0 { 1.0 } else { -1.0 };
        vector[index] += sign * weight;
    };
    for token in &tokens {
        add_feature(token, 1.0);
    }
    for pair in tokens.windows(2) {
        let feature = format!("{} {}", pair[0], pair[1]);
        add_feature(&feature, 0.5);
    }
    let norm = vector.iter().map(|value| value * value).sum::<f32>().sqrt();
    if norm > 0.0 {
        for value in &mut vector {
            *value /= norm;
        }
    }
    vector
}

pub fn vector_literal(values: &[f32]) -> String {
    let mut out = String::from("[");
    for (index, value) in values.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        out.push_str(&format!("{value:.8}"));
    }
    out.push(']');
    out
}

pub(crate) async fn pgvector_available_conn(conn: &mut sqlx::PgConnection) -> anyhow::Result<bool> {
    let ready: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector')
            AND EXISTS (
                SELECT 1 FROM information_schema.columns
                WHERE table_schema = current_schema()
                  AND table_name = 'scoped_brain_entries'
                  AND column_name = 'embedding'
            )",
    )
    .fetch_one(&mut *conn)
    .await?;
    Ok(ready)
}

/// True when pgvector is installed and the Brain embedding column exists.
pub async fn pgvector_available(pool: &PgPool) -> anyhow::Result<bool> {
    let mut conn = pool.acquire().await?;
    pgvector_available_conn(&mut conn).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn simhash_flags_a_one_sentence_difference() {
        let title = "Deploy checklist";
        let existing = "Run the full test suite before merging. Apply database migrations only after a backup. Verify the staging deployment before production.";
        let edited = format!("{existing} Notify the team when production is updated.");
        let existing_tokens = token_set(&format!("{title} {existing}"));
        let edited_tokens = token_set(&format!("{title} {edited}"));
        let match_found = near_duplicate_match(
            simhash(title, existing),
            &existing_tokens,
            simhash(title, &edited),
            &edited_tokens,
        );
        assert!(match_found.is_some(), "one added sentence should match");
    }

    #[test]
    fn simhash_keeps_unrelated_notes_apart() {
        let existing = "Run the full test suite before merging. Apply database migrations only after a backup. Verify the staging deployment before production.";
        let unrelated =
            "The design system uses a blue accent color and rounded corners for buttons.";
        let existing_tokens = token_set(&format!("Deploy checklist {existing}"));
        let unrelated_tokens = token_set(&format!("Design system {unrelated}"));
        assert!(near_duplicate_match(
            simhash("Deploy checklist", existing),
            &existing_tokens,
            simhash("Design system", unrelated),
            &unrelated_tokens,
        )
        .is_none());
    }

    #[test]
    fn embeddings_rank_related_text_above_unrelated() {
        let query = embed_text("take a database backup before migrations");
        let related = embed_text("Apply database migrations only after a backup. Verify staging.");
        let unrelated = embed_text("The button has rounded corners and a blue accent.");
        let cosine =
            |a: &[f32], b: &[f32]| -> f32 { a.iter().zip(b.iter()).map(|(x, y)| x * y).sum() };
        assert!(cosine(&query, &related) > cosine(&query, &unrelated));
    }
}
