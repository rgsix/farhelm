#![cfg(target_os = "linux")]
pub mod address;
pub mod config;
pub mod connection;
pub mod disk;
mod docker;
pub mod easytier;
pub mod executor;
mod files;
pub use files::reconcile_vault;
pub mod health;
mod host_config;
mod host_text;
pub mod identity;
pub mod journal;
pub mod metrics;
mod netlink;
pub mod network;
mod network_details;
mod network_diagnostics;
pub mod network_probes;
mod network_sockets;
mod processes;
pub mod protocol;
mod resource_details;
pub mod routes;
pub mod script_io;
mod services;
pub mod sudo;
pub mod tcp_forward;
pub mod terminal;
pub mod terminal_privilege;
pub mod trust;
pub mod upgrade;

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("system clock predates Unix epoch")
        .as_millis() as i64
}
