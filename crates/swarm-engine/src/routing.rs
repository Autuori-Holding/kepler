//! Thompson-sampling order for the worker model chain (reward = verify passed on the first attempt).

use rand::Rng;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelRecord {
    pub model: String,
    pub passed_first_attempt: u32,
    pub other: u32,
}

fn sample_standard_normal<R: Rng + ?Sized>(rng: &mut R) -> f64 {
    let u1 = rng.gen_range(f64::EPSILON..1.0);
    let u2 = rng.gen_range(f64::EPSILON..1.0);
    (-2.0 * u1.ln()).sqrt() * (2.0 * std::f64::consts::PI * u2).cos()
}

fn sample_gamma<R: Rng + ?Sized>(rng: &mut R, shape: f64) -> f64 {
    if shape < 1.0 {
        let u = rng.gen_range(f64::EPSILON..1.0);
        return sample_gamma(rng, shape + 1.0) * u.powf(1.0 / shape);
    }
    let d = shape - 1.0 / 3.0;
    let c = 1.0 / (9.0 * d).sqrt();
    loop {
        let x = sample_standard_normal(rng);
        let v = (1.0 + c * x).powi(3);
        if v <= 0.0 {
            continue;
        }
        let u = rng.gen_range(f64::EPSILON..1.0);
        if u.ln() < 0.5 * x * x + d - d * v + d * v.ln() {
            return d * v;
        }
    }
}

pub fn sample_beta<R: Rng + ?Sized>(rng: &mut R, alpha: f64, beta: f64) -> f64 {
    let x = sample_gamma(rng, alpha);
    let y = sample_gamma(rng, beta);
    x / (x + y)
}

pub fn thompson_order<R: Rng + ?Sized>(records: &[ModelRecord], rng: &mut R) -> Vec<String> {
    let mut scored: Vec<(String, f64, usize)> = records
        .iter()
        .enumerate()
        .map(|(index, record)| {
            let draw = sample_beta(
                rng,
                1.0 + record.passed_first_attempt as f64,
                1.0 + record.other as f64,
            );
            (record.model.clone(), draw, index)
        })
        .collect();
    scored.sort_by(|a, b| b.1.total_cmp(&a.1).then(a.2.cmp(&b.2)));
    scored.into_iter().map(|(model, _, _)| model).collect()
}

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
