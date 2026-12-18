//! Graceful-shutdown signal shared by every binary (R0.5).
//!
//! Containers are stopped with SIGTERM (`docker stop`, compose) and developers press Ctrl-C;
//! both mean "stop taking new work, finish what is in flight". Draining and the grace deadline
//! are the binary's job; this module only says *when*.

/// Resolves once SIGTERM or Ctrl-C (SIGINT) arrives.
///
/// If a handler cannot be installed, that source is logged and ignored rather than treated as
/// a shutdown request, so a broken signal setup never stops a healthy process.
pub async fn shutdown_signal() {
    let ctrl_c = async {
        if let Err(err) = tokio::signal::ctrl_c().await {
            tracing::error!(error = %err, "failed to listen for Ctrl-C");
            std::future::pending::<()>().await;
        }
    };

    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut stream) => {
                stream.recv().await;
            }
            Err(err) => {
                tracing::error!(error = %err, "failed to listen for SIGTERM");
                std::future::pending::<()>().await;
            }
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        () = ctrl_c => tracing::info!("received Ctrl-C, shutting down"),
        () = terminate => tracing::info!("received SIGTERM, shutting down"),
    }
}
