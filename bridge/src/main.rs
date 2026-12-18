fn main() {
    if let Err(message) = slick_gh_bridge::main_from_env() {
        eprintln!("[gh-helper-bridge] {message}");
        std::process::exit(1);
    }
}
