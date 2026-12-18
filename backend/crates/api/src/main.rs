//! `anticloud-api` binary: load and validate the config, start tracing, build the handles,
//! make sure the bucket exists, then serve until SIGTERM/Ctrl-C and drain in-flight requests
//! for at most `SHUTDOWN_GRACE_SECONDS`.
//!
//! `anticloud-api healthcheck` probes `/readyz` on the local listener and exits 0 when ready;
//! the runtime image is distroless (no curl/wget), so the container healthcheck uses it.

use std::net::{Ipv4Addr, SocketAddr};
use std::process::ExitCode;
use std::time::Duration;

use anticloud_core::config::{API_DEFAULT_MAX_CONNECTIONS, Config};
use anticloud_core::ctx::Ctx;
use anticloud_core::realtime::RealtimeHub;
use anticloud_core::shutdown::shutdown_signal;
use anticloud_core::telemetry::init_tracing;
use anyhow::Context;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

#[tokio::main]
async fn main() -> ExitCode {
    let config = match Config::from_env() {
        Ok(config) => config,
        Err(err) => {
            eprintln!("{err}");
            return ExitCode::FAILURE;
        }
    };
    if std::env::args().nth(1).as_deref() == Some("healthcheck") {
        return healthcheck(config.api_bind).await;
    }
    if let Err(err) = init_tracing(&config) {
        eprintln!("{:#}", anyhow::Error::from(err));
        return ExitCode::FAILURE;
    }
    match run(config).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            tracing::error!(error = format!("{err:#}"), "api stopped with an error");
            ExitCode::FAILURE
        }
    }
}

/// Serve until the shutdown signal, then drain within the grace period.
async fn run(config: Config) -> anyhow::Result<()> {
    let bind = config.api_bind;
    let grace = Duration::from_secs(config.shutdown_grace_seconds);
    let ctx = Ctx::connect(config, API_DEFAULT_MAX_CONNECTIONS)
        .context("failed to build infrastructure handles")?;

    // Like instrumentation.ts: a storage outage at boot is logged, not fatal.
    if let Err(err) = ctx.storage.ensure_bucket().await {
        tracing::error!(error = ?err.source_error(), "failed to ensure the storage bucket exists");
    }

    let listener = TcpListener::bind(bind)
        .await
        .with_context(|| format!("failed to bind {bind}"))?;
    tracing::info!(%bind, "api listening");

    // One notification subscriber per process (R6.2); shut down first on SIGTERM so open SSE
    // streams end instead of holding the drain until the grace period.
    let hub = RealtimeHub::start(&ctx.redis);
    let (stop_tx, mut stop_rx) = tokio::sync::watch::channel(false);
    let server = axum::serve(listener, anticloud_api::app_with_hub(ctx, hub.clone())).with_graceful_shutdown(
        async move {
            let _ = stop_rx.wait_for(|stop| *stop).await;
        },
    );
    let mut server = tokio::spawn(async move { server.await });

    tokio::select! {
        joined = &mut server => return joined.context("server task failed")?.context("server failed"),
        () = shutdown_signal() => {}
    }
    hub.shutdown();
    let _ = stop_tx.send(true);
    let Ok(joined) = tokio::time::timeout(grace, &mut server).await else {
        server.abort();
        anyhow::bail!("in-flight requests did not drain within {}s", grace.as_secs());
    };
    joined.context("server task failed")?.context("server failed")?;
    tracing::info!("api drained, exiting");
    Ok(())
}

/// `GET /readyz` on the local listener over plain HTTP/1.0; exit 0 only on a 200.
async fn healthcheck(bind: SocketAddr) -> ExitCode {
    let target = if bind.ip().is_unspecified() {
        SocketAddr::from((Ipv4Addr::LOCALHOST, bind.port()))
    } else {
        bind
    };
    let probe = async {
        let mut stream = TcpStream::connect(target).await?;
        stream
            .write_all(b"GET /readyz HTTP/1.0\r\nHost: localhost\r\n\r\n")
            .await?;
        let mut head = [0u8; 12];
        stream.read_exact(&mut head).await?;
        Ok::<bool, std::io::Error>(head.starts_with(b"HTTP/1.") && &head[8..12] == b" 200")
    };
    match tokio::time::timeout(Duration::from_secs(5), probe).await {
        Ok(Ok(true)) => ExitCode::SUCCESS,
        _ => ExitCode::FAILURE,
    }
}
