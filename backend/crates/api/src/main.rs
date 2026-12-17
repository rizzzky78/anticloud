//! `anticloud-api` binary entry point. Boot sequence (config, pools, tracing, graceful
//! shutdown) arrives with R0.5.

fn main() {
    let _router = anticloud_api::app();
}
