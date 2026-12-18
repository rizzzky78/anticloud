//! Per-process notification fan-out for SSE (R6.2; port of `lib/realtime.ts`).
//!
//! ```text
//! PUBLISH notify:<userId> ──► one PSUBSCRIBE notify:* connection per process (subscriber task)
//!                               └─► DashMap<userId, broadcast::Sender<Arc<str>>>
//!                                      └─► one broadcast::Receiver per open stream (Subscription)
//! ```
//!
//! - Redis connections stay constant however many streams are open: the hub owns exactly one
//!   pub/sub connection.
//! - A user's channel exists only while at least one [`Subscription`] for that user is alive:
//!   it is created by the first [`RealtimeHub::subscribe`] and removed when the last
//!   subscription drops.
//! - Backpressure: each user's channel buffers [`PER_USER_CAPACITY`] payloads. A stream that
//!   falls further behind skips what it missed ([`Subscription::recv`] swallows `Lagged`); the
//!   client re-syncs the unread count on reconnect, the same contract as TS.
//! - When Redis drops, the subscriber task reconnects with backoff (1 s doubling to 30 s) and
//!   open subscriptions keep receiving afterwards without noticing. A ping every 30 s detects
//!   half-open connections that never deliver a close.
//! - [`RealtimeHub::shutdown`] ends every open subscription, so SSE responses finish and
//!   graceful shutdown does not wait on them.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use ::redis::Msg;
use ::redis::aio::PubSub;
use dashmap::DashMap;
use futures::{Stream, StreamExt};
use tokio::sync::broadcast;
use tokio::sync::broadcast::error::RecvError;
use tokio::task::JoinHandle;

use crate::error::{AppError, AppResult};
use crate::notify::NOTIFY_CHANNEL_PREFIX;
use crate::redis::RedisHandle;

/// Payloads buffered per user before a slow stream starts skipping. Notifications are rare and
/// small, so this only overflows for a stalled client.
pub const PER_USER_CAPACITY: usize = 64;

/// First reconnect delay after the pub/sub connection is lost.
const BACKOFF_MIN: Duration = Duration::from_secs(1);
/// Upper bound of the doubling reconnect delay.
const BACKOFF_MAX: Duration = Duration::from_secs(30);
/// Connect and `PSUBSCRIBE` deadline; Redis is on the private network.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// How often the idle connection is pinged to detect a half-open socket.
const HEALTH_INTERVAL: Duration = Duration::from_secs(30);
/// Ping reply deadline.
const PING_TIMEOUT: Duration = Duration::from_secs(5);

/// One published notification payload (the JSON from [`crate::notify::encode_payload`]),
/// shared by every stream of the user without copying.
pub type Payload = Arc<str>;

/// Open channels by user id.
type Channels = DashMap<String, broadcast::Sender<Payload>>;

/// The process-wide fan-out hub. Cheap to clone; every clone is the same hub.
#[derive(Clone)]
pub struct RealtimeHub {
    inner: Arc<Inner>,
}

impl std::fmt::Debug for RealtimeHub {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RealtimeHub")
            .field("users", &self.inner.shared.channels.len())
            .field("connected", &self.is_connected())
            .finish_non_exhaustive()
    }
}

/// State shared by the hub handles, the subscriber task and the subscriptions.
struct Shared {
    channels: Channels,
    /// Pub/sub connections opened so far (1 + reconnects).
    connections: AtomicU64,
    /// Whether the pub/sub connection is currently subscribed.
    connected: AtomicBool,
    /// Set by [`RealtimeHub::shutdown`]; no channel is created afterwards.
    closed: AtomicBool,
}

/// Owned by the hub handles: the last handle dropped shuts the hub down.
struct Inner {
    shared: Arc<Shared>,
    task: JoinHandle<()>,
}

impl Inner {
    fn shutdown(&self) {
        self.shared.closed.store(true, Ordering::Release);
        self.task.abort();
        self.shared.connected.store(false, Ordering::Release);
        // Dropping the senders closes every receiver.
        self.shared.channels.clear();
    }
}

impl Drop for Inner {
    fn drop(&mut self) {
        self.shutdown();
    }
}

impl RealtimeHub {
    /// Start the hub: spawns the subscriber task, which connects in the background (a Redis
    /// outage at boot only delays delivery). Must be called inside the Tokio runtime, once per
    /// process.
    #[must_use]
    pub fn start(redis: &RedisHandle) -> Self {
        let shared = Arc::new(Shared {
            channels: DashMap::new(),
            connections: AtomicU64::new(0),
            connected: AtomicBool::new(false),
            closed: AtomicBool::new(false),
        });
        let task = tokio::spawn(subscriber_loop(redis.client.clone(), Arc::clone(&shared)));
        Self {
            inner: Arc::new(Inner { shared, task }),
        }
    }

    /// Receive `user_id`'s notifications from now on. Dropping the subscription unsubscribes.
    /// After [`RealtimeHub::shutdown`] the subscription is already ended.
    #[must_use]
    pub fn subscribe(&self, user_id: &str) -> Subscription {
        let shared = &self.inner.shared;
        let rx = if shared.closed.load(Ordering::Acquire) {
            closed_receiver()
        } else {
            let rx = shared
                .channels
                .entry(user_id.to_owned())
                .or_insert_with(|| broadcast::channel(PER_USER_CAPACITY).0)
                .subscribe();
            // A shutdown that cleared the map between the check and the insert must not leave
            // a channel nobody will ever feed or close.
            if shared.closed.load(Ordering::Acquire) {
                shared.channels.remove(user_id);
                closed_receiver()
            } else {
                rx
            }
        };
        Subscription {
            rx,
            user_id: user_id.to_owned(),
            shared: Arc::clone(&self.inner.shared),
        }
    }

    /// Stop the subscriber task and end every open subscription (their `recv` returns `None`).
    pub fn shutdown(&self) {
        self.inner.shutdown();
    }

    /// Pub/sub connections opened so far: 1 after the first connect, +1 per reconnect.
    #[must_use]
    pub fn connections_opened(&self) -> u64 {
        self.inner.shared.connections.load(Ordering::Acquire)
    }

    /// Whether the pub/sub connection is currently up and subscribed.
    #[must_use]
    pub fn is_connected(&self) -> bool {
        self.inner.shared.connected.load(Ordering::Acquire)
    }

    /// Users with at least one open subscription.
    #[must_use]
    pub fn user_count(&self) -> usize {
        self.inner.shared.channels.len()
    }
}

/// A receiver whose sender is already gone: `recv` returns `None` at once.
fn closed_receiver() -> broadcast::Receiver<Payload> {
    broadcast::channel(1).1
}

/// One open stream's view of a user's notifications.
pub struct Subscription {
    rx: broadcast::Receiver<Payload>,
    user_id: String,
    shared: Arc<Shared>,
}

impl std::fmt::Debug for Subscription {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Subscription")
            .field("user_id", &self.user_id)
            .finish_non_exhaustive()
    }
}

impl Subscription {
    /// The next payload. Payloads missed by a lagging stream are skipped. `None` once the hub
    /// shut down.
    pub async fn recv(&mut self) -> Option<Payload> {
        loop {
            match self.rx.recv().await {
                Ok(payload) => return Some(payload),
                Err(RecvError::Lagged(skipped)) => {
                    tracing::debug!(user_id = %self.user_id, skipped, "slow notification stream skipped payloads");
                }
                Err(RecvError::Closed) => return None,
            }
        }
    }

    /// The subscription as a stream of payloads (for `axum::response::Sse`). Ends when the hub
    /// shuts down; dropping the stream unsubscribes.
    pub fn into_stream(self) -> impl Stream<Item = Payload> + Send + 'static {
        futures::stream::unfold(self, |mut sub| async move { sub.recv().await.map(|p| (p, sub)) })
    }
}

impl Drop for Subscription {
    fn drop(&mut self) {
        // Our receiver is still alive here, so a count of 1 means we are the last one. The
        // map's shard lock serialises this with `subscribe`, so a concurrent new subscriber
        // either keeps the channel alive or creates a fresh one.
        self.shared
            .channels
            .remove_if(&self.user_id, |_, tx| tx.receiver_count() <= 1);
    }
}

/// Keep one pub/sub connection subscribed for the life of the process, reconnecting with
/// backoff.
async fn subscriber_loop(client: ::redis::Client, shared: Arc<Shared>) {
    let pattern = format!("{NOTIFY_CHANNEL_PREFIX}*");
    let mut backoff = BACKOFF_MIN;
    loop {
        match connect(&client, &pattern).await {
            Ok(pubsub) => {
                shared.connections.fetch_add(1, Ordering::AcqRel);
                shared.connected.store(true, Ordering::Release);
                tracing::info!("realtime subscriber connected");
                backoff = BACKOFF_MIN;
                pump(pubsub, &shared.channels).await;
                shared.connected.store(false, Ordering::Release);
                tracing::warn!("realtime subscriber lost its Redis connection; reconnecting");
            }
            Err(err) => {
                tracing::warn!(error = %err, retry_in_secs = backoff.as_secs(), "realtime subscriber cannot connect");
            }
        }
        tokio::time::sleep(backoff).await;
        backoff = (backoff * 2).min(BACKOFF_MAX);
    }
}

/// Open a pub/sub connection and pattern-subscribe to every user channel.
async fn connect(client: &::redis::Client, pattern: &str) -> AppResult<PubSub> {
    let mut pubsub = tokio::time::timeout(CONNECT_TIMEOUT, client.get_async_pubsub())
        .await
        .map_err(AppError::internal)?
        .map_err(AppError::internal)?;
    tokio::time::timeout(CONNECT_TIMEOUT, pubsub.psubscribe(pattern))
        .await
        .map_err(AppError::internal)?
        .map_err(AppError::internal)?;
    Ok(pubsub)
}

/// Deliver messages until the connection ends or stops answering pings.
async fn pump(pubsub: PubSub, channels: &Channels) {
    let (mut sink, mut messages) = pubsub.split();
    let mut health = tokio::time::interval(HEALTH_INTERVAL);
    // The first tick of an interval fires at once; the connection was just proven alive.
    health.reset();
    loop {
        tokio::select! {
            message = messages.next() => match message {
                Some(message) => dispatch(&message, channels),
                None => return,
            },
            _ = health.tick() => {
                // In subscribed mode PING answers `["pong", ""]`, so accept any value.
                let pong = tokio::time::timeout(PING_TIMEOUT, sink.ping::<::redis::Value>()).await;
                if !matches!(pong, Ok(Ok(_))) {
                    return;
                }
            }
        }
    }
}

/// Hand one message to the user's open streams, if any.
fn dispatch(message: &Msg, channels: &Channels) {
    let Some(user_id) = message.get_channel_name().strip_prefix(NOTIFY_CHANNEL_PREFIX) else {
        return;
    };
    let Some(tx) = channels.get(user_id) else { return };
    let payload: Payload = String::from_utf8_lossy(message.get_payload_bytes()).into();
    // Fails only when the last receiver dropped a moment ago; nothing to deliver then.
    let _ = tx.send(payload);
}
