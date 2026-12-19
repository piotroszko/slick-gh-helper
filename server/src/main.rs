fn main() {
    if let Err(message) = slick_gh_helper_server::main_from_env() {
        eprintln!("[gh-helper-server] {message}");
        std::process::exit(1);
    }
}
