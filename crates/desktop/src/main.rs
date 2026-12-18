#![forbid(unsafe_code)]

use rune::{AppSpec, Cx, El, col, text};

fn view(_s: &(), _: &mut Cx<()>) -> El {
    col().w_full().h_full().fill(rune::Color::BLACK).child(text("Kepler"))
}

fn main() {
    rune::run(AppSpec::new("Kepler", (320.0, 200.0), || (), view));
}
