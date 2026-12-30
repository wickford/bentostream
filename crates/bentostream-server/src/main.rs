use std::path::PathBuf;

use anyhow::Result;
use bentostream_core::proxy::{start_local_server, AppState};
use bentostream_core::storage::AppStorage;
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let port: u16 = std::env::var("BENTOSTREAM_PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(14280);

    let dist_dir = std::env::var("BENTOSTREAM_DIST_DIR")
        .ok()
        .map(PathBuf::from)
        .or_else(|| {
            let candidate = PathBuf::from("dist");
            if candidate.exists() {
                Some(candidate)
            } else {
                None
            }
        });

    let storage = AppStorage::new_default()?;
    let data_dir_str = storage.data_dir().display().to_string();
    let state = AppState::initialize(storage)?;
    let running = start_local_server(state, port, dist_dir.clone()).await?;

    tracing::info!(
        "BentoStream local server & HLS proxy listening on http://{}",
        running.addr
    );
    tracing::info!("Persistent data directory: {}", data_dir_str);
    if let Some(dir) = dist_dir {
        tracing::info!("Serving frontend static files from {:?}", dir);
    }

    tokio::signal::ctrl_c().await?;
    running.handle.abort();
    Ok(())
}
