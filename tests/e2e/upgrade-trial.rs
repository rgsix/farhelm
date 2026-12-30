//! Isolated upgrade E2E only. The worker never claims a successful trial.
fn main() {
    match std::env::args().nth(1).as_deref() {
        Some("--build-info") => println!(
            r#"{{"version":"{}","arch":"{}","upgrade_protocol":1}}"#,
            env!("TRIAL_VERSION"),
            std::env::consts::ARCH
        ),
        Some("--worker") if env!("TRIAL_FAILURE") == "timeout" => {
            std::thread::sleep(std::time::Duration::from_secs(180));
        }
        _ => std::process::exit(42),
    }
}
