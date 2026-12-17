---
modello: auto
tipo: file
file:
  - crates/swarm-engine/src/routing.rs
---
GOAL: Create the file `crates/swarm-engine/src/routing.rs`, a pure module that orders worker models with Thompson sampling.

1. Create `crates/swarm-engine/src/routing.rs`. It starts with the doc line `//! Thompson-sampling order for the worker model chain (reward = verify passed on the first attempt).` and `use rand::Rng;`. The crate is Rust edition 2024, where `gen` is a reserved word: never call `rng.gen()`; draw uniform numbers only with `rng.gen_range(f64::EPSILON..1.0)`.
2. Add the public struct (derive `Debug, Clone, PartialEq, Eq`) with public fields: `ModelRecord { model: String, passed_first_attempt: u32, other: u32 }`. `other` counts tasks that did not pass verify on the first attempt.
3. Add `fn sample_standard_normal<R: Rng + ?Sized>(rng: &mut R) -> f64` with the Box-Muller transform: draw `u1` and `u2` with `rng.gen_range(f64::EPSILON..1.0)` and return `(-2.0 * u1.ln()).sqrt() * (2.0 * std::f64::consts::PI * u2).cos()`.
4. Add `fn sample_gamma<R: Rng + ?Sized>(rng: &mut R, shape: f64) -> f64` with the Marsaglia-Tsang method. For `shape < 1.0` return `sample_gamma(rng, shape + 1.0) * u.powf(1.0 / shape)` where `u` is drawn with `rng.gen_range(f64::EPSILON..1.0)`. For `shape >= 1.0` use `d = shape - 1.0 / 3.0` and `c = 1.0 / (9.0 * d).sqrt()`, then loop: draw `x = sample_standard_normal(rng)`, set `v = (1.0 + c * x).powi(3)`, skip the round when `v <= 0.0`, draw `u` with `rng.gen_range(f64::EPSILON..1.0)`, and return `d * v` when `u.ln() < 0.5 * x * x + d - d * v + d * v.ln()`.
5. Add `pub fn sample_beta<R: Rng + ?Sized>(rng: &mut R, alpha: f64, beta: f64) -> f64` returning `x / (x + y)` where `x = sample_gamma(rng, alpha)` and `y = sample_gamma(rng, beta)`.
6. Add `pub fn thompson_order<R: Rng + ?Sized>(records: &[ModelRecord], rng: &mut R) -> Vec<String>`. For every record draw `sample_beta(rng, 1.0 + passed_first_attempt as f64, 1.0 + other as f64)`. Sort the pairs by the draw in descending order, using `f64::total_cmp` and the input index as the tie breaker (the lower index first). Return the model names in that order. Every input record appears exactly once.
7. Append this test module at the bottom of the file, exactly as written:

```rust
#[cfg(test)]
mod tests {
    use super::*;
    use rand::{rngs::StdRng, SeedableRng};

    fn rec(model: &str, passed: u32, other: u32) -> ModelRecord {
        ModelRecord {
            model: model.to_string(),
            passed_first_attempt: passed,
            other,
        }
    }

    #[test]
    fn beta_sample_mean_matches_theory() {
        let mut rng = StdRng::seed_from_u64(7);
        let n = 20_000;
        let mean = (0..n).map(|_| sample_beta(&mut rng, 2.0, 5.0)).sum::<f64>() / n as f64;
        assert!((mean - 2.0 / 7.0).abs() < 0.01, "mean was {mean}");
    }

    #[test]
    fn beta_samples_stay_inside_the_unit_interval() {
        let mut rng = StdRng::seed_from_u64(11);
        for _ in 0..5_000 {
            let x = sample_beta(&mut rng, 0.5, 0.5);
            assert!((0.0..=1.0).contains(&x), "sample was {x}");
        }
    }

    #[test]
    fn the_same_seed_gives_the_same_order() {
        let records = vec![rec("a", 3, 1), rec("b", 2, 2), rec("c", 0, 0)];
        let first = thompson_order(&records, &mut StdRng::seed_from_u64(42));
        let second = thompson_order(&records, &mut StdRng::seed_from_u64(42));
        assert_eq!(first, second);
    }

    #[test]
    fn a_strong_record_leads_a_weak_one() {
        let records = vec![rec("weak", 0, 50), rec("strong", 50, 0)];
        for seed in 0..200 {
            let order = thompson_order(&records, &mut StdRng::seed_from_u64(seed));
            assert_eq!(order[0], "strong", "seed {seed}");
        }
    }

    #[test]
    fn every_model_appears_once_and_unknown_models_are_kept() {
        let records = vec![rec("a", 5, 0), rec("new", 0, 0), rec("b", 1, 4)];
        let mut order = thompson_order(&records, &mut StdRng::seed_from_u64(3));
        order.sort();
        assert_eq!(order, vec!["a", "b", "new"]);
    }

    #[test]
    fn an_empty_chain_gives_an_empty_order() {
        let order = thompson_order(&[], &mut StdRng::seed_from_u64(1));
        assert!(order.is_empty());
    }
}
```

8. Do nothing else: no other file, no other function, no extra test.

CHECK:
- the file `crates/swarm-engine/src/routing.rs` exists and the test module is byte for byte the one above
- only the six functions and the struct named above exist outside the test module
- no call to `rng.gen()` and no `unwrap`, `expect` or `panic!` outside the test module
- the only file touched is `crates/swarm-engine/src/routing.rs`
