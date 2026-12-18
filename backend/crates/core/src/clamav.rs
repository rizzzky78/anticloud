//! clamd INSTREAM client (R11.1; port of `lib/clamav.ts`).
//!
//! Speaks clamd's null-terminated `z` commands over TCP. Content is streamed with
//! `zINSTREAM` as length-prefixed frames of at most 64 KiB, so nothing is buffered in full or
//! written to disk. Only the worker scans; the API may ping.

use std::io::ErrorKind;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::time::timeout;

use crate::error::AppError;

/// Largest INSTREAM frame sent to clamd.
const MAX_FRAME: usize = 64 * 1024;
/// `pingClamd` budget for the whole exchange.
const PING_TIMEOUT: Duration = Duration::from_secs(2);
/// Unknown replies are quoted in errors up to this many characters.
const REPLY_QUOTE_LEN: usize = 200;

/// Where clamd listens and how long to wait for it (`CLAMAV_*` settings).
#[derive(Debug, Clone)]
pub struct ClamdConfig {
    /// `CLAMAV_HOST`.
    pub host: String,
    /// `CLAMAV_PORT` (clamd default 3310).
    pub port: u16,
    /// `CLAMAV_TIMEOUT_MS`: longest silence allowed while connecting and streaming.
    pub idle_timeout: Duration,
    /// `CLAMAV_SCAN_TIMEOUT_MS`: how long to wait for the verdict once the stream ended.
    /// clamd sends nothing until it has scanned, so a slow scan is not an idle peer.
    pub scan_timeout: Duration,
}

/// What clamd concluded about a stream.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScanVerdict {
    /// `stream: OK`.
    Clean,
    /// `stream: <signature> FOUND`.
    Infected(String),
    /// The stream exceeded clamd's `StreamMaxLength`.
    TooLarge,
}

/// Why a clamd exchange failed. Every variant means "no verdict": the scan job retries.
#[derive(Debug, thiserror::Error)]
pub enum ClamdError {
    /// The TCP connection could not be opened.
    #[error("cannot connect to clamd: {0}")]
    Connect(#[source] std::io::Error),
    /// Reading or writing the socket failed.
    #[error("clamd connection failed: {0}")]
    Io(#[source] std::io::Error),
    /// Reading the content to scan failed; never reported as clamd's verdict.
    #[error("reading the content to scan failed: {0}")]
    Source(#[source] std::io::Error),
    /// No activity for `idle_timeout` while connecting or streaming.
    #[error("clamd timed out after {0:?} without activity")]
    IdleTimeout(Duration),
    /// No verdict within `scan_timeout` after the stream ended.
    #[error("clamd sent no verdict within {0:?} after the stream ended")]
    VerdictTimeout(Duration),
    /// clamd closed the connection without replying.
    #[error("clamd closed the connection without a reply")]
    Closed,
    /// clamd replied with something this client does not understand.
    #[error("unexpected clamd reply: {0}")]
    UnexpectedReply(String),
}

impl From<ClamdError> for AppError {
    fn from(err: ClamdError) -> Self {
        Self::internal(err)
    }
}

/// The peer hung up while we were writing; its reply may still be readable.
fn is_peer_closed(err: &std::io::Error) -> bool {
    matches!(
        err.kind(),
        ErrorKind::BrokenPipe | ErrorKind::ConnectionReset | ErrorKind::ConnectionAborted
    )
}

/// Reply text up to the null terminator, trimmed (`replyText`).
fn reply_text(buf: &[u8]) -> String {
    let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
    String::from_utf8_lossy(&buf[..end]).trim().to_owned()
}

fn quote(reply: &str) -> String {
    reply.chars().take(REPLY_QUOTE_LEN).collect()
}

/// Read until the first null byte, or whatever arrived before the peer closed.
async fn read_reply<R: AsyncRead + Unpin>(reader: &mut R) -> Result<String, ClamdError> {
    let mut received = Vec::new();
    let mut chunk = [0u8; 1024];
    loop {
        match reader.read(&mut chunk).await {
            Ok(0) => break,
            Ok(n) => {
                received.extend_from_slice(&chunk[..n]);
                if chunk[..n].contains(&0) {
                    break;
                }
            }
            Err(err) if is_peer_closed(&err) => break,
            Err(err) => return Err(ClamdError::Io(err)),
        }
    }
    let reply = reply_text(&received);
    if reply.is_empty() {
        Err(ClamdError::Closed)
    } else {
        Ok(reply)
    }
}

async fn connect(config: &ClamdConfig, limit: Duration) -> Result<TcpStream, ClamdError> {
    timeout(limit, TcpStream::connect((config.host.as_str(), config.port)))
        .await
        .map_err(|_| ClamdError::IdleTimeout(limit))?
        .map_err(ClamdError::Connect)
}

/// One request/reply command (`zPING`, `zVERSION`) with `limit` on each step.
async fn command(config: &ClamdConfig, cmd: &[u8], limit: Duration) -> Result<String, ClamdError> {
    let mut stream = connect(config, limit).await?;
    timeout(limit, stream.write_all(cmd))
        .await
        .map_err(|_| ClamdError::IdleTimeout(limit))?
        .map_err(ClamdError::Io)?;
    timeout(limit, read_reply(&mut stream))
        .await
        .map_err(|_| ClamdError::IdleTimeout(limit))?
}

/// Outcome of writing the stream, before the verdict is read.
enum Pumped {
    /// Everything, including the zero-length terminator, was written.
    Done,
    /// clamd hung up mid-stream (typically after a size-limit reply).
    PeerClosed,
}

/// Write `zINSTREAM`, the content as ≤ 64 KiB frames, then the zero-length terminator.
/// Every source read and socket write must make progress within `idle`.
async fn pump<R, W>(writer: &mut W, source: &mut R, idle: Duration) -> Result<Pumped, ClamdError>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    async fn write<W: AsyncWrite + Unpin>(
        writer: &mut W,
        bytes: &[u8],
        idle: Duration,
    ) -> Result<Option<Pumped>, ClamdError> {
        match timeout(idle, writer.write_all(bytes)).await {
            Err(_) => Err(ClamdError::IdleTimeout(idle)),
            Ok(Err(err)) if is_peer_closed(&err) => Ok(Some(Pumped::PeerClosed)),
            Ok(Err(err)) => Err(ClamdError::Io(err)),
            Ok(Ok(())) => Ok(None),
        }
    }

    if let Some(stop) = write(writer, b"zINSTREAM\0", idle).await? {
        return Ok(stop);
    }
    let mut frame = vec![0u8; MAX_FRAME];
    loop {
        let n = timeout(idle, source.read(&mut frame))
            .await
            .map_err(|_| ClamdError::IdleTimeout(idle))?
            .map_err(ClamdError::Source)?;
        if n == 0 {
            break;
        }
        // `n <= MAX_FRAME`, so the length always fits the u32 frame header.
        let len = u32::try_from(n).unwrap_or(u32::MAX).to_be_bytes();
        if let Some(stop) = write(writer, &len, idle).await? {
            return Ok(stop);
        }
        if let Some(stop) = write(writer, &frame[..n], idle).await? {
            return Ok(stop);
        }
    }
    if let Some(stop) = write(writer, &[0u8; 4], idle).await? {
        return Ok(stop);
    }
    Ok(Pumped::Done)
}

/// Map an INSTREAM reply to a verdict (`parseScanReply`); unknown replies are errors.
fn parse_scan_reply(reply: &str) -> Result<ScanVerdict, ClamdError> {
    if reply == "stream: OK" {
        return Ok(ScanVerdict::Clean);
    }
    if let Some(signature) = reply
        .strip_prefix("stream: ")
        .and_then(|rest| rest.strip_suffix(" FOUND"))
        .filter(|sig| !sig.is_empty())
    {
        return Ok(ScanVerdict::Infected(signature.trim().to_owned()));
    }
    if reply.to_ascii_lowercase().contains("size limit exceeded") && reply.ends_with("ERROR") {
        return Ok(ScanVerdict::TooLarge);
    }
    Err(ClamdError::UnexpectedReply(quote(reply)))
}

/// Scan a byte stream with clamd `INSTREAM` (`scanStream`).
///
/// Applies `idle_timeout` while connecting and streaming, then waits up to `scan_timeout`
/// for the verdict. A reply that arrives early (clamd stops reading at its size limit) wins
/// over the rest of the upload. The source is only read, never closed; drop it afterwards.
#[tracing::instrument(skip_all, fields(host = %config.host, port = config.port))]
pub async fn scan_stream<R>(config: &ClamdConfig, source: &mut R) -> Result<ScanVerdict, ClamdError>
where
    R: AsyncRead + Unpin,
{
    let mut stream = connect(config, config.idle_timeout).await?;
    let (mut reader, mut writer) = stream.split();
    let reply = read_reply(&mut reader);
    tokio::pin!(reply);

    let reply = tokio::select! {
        early = &mut reply => early?,
        pumped = pump(&mut writer, source, config.idle_timeout) => {
            let limit = match pumped? {
                Pumped::Done => config.scan_timeout,
                Pumped::PeerClosed => config.idle_timeout,
            };
            timeout(limit, &mut reply)
                .await
                .map_err(|_| ClamdError::VerdictTimeout(limit))??
        }
    };
    parse_scan_reply(&reply)
}

/// True when clamd answers `PONG` within 2 s (`pingClamd`). Never fails.
pub async fn ping(config: &ClamdConfig) -> bool {
    matches!(
        timeout(PING_TIMEOUT, command(config, b"zPING\0", PING_TIMEOUT)).await,
        Ok(Ok(reply)) if reply == "PONG"
    )
}

/// Engine and signature database version (`clamdVersion`), e.g.
/// `ClamAV 1.4.1/27490/Tue Dec 16 09:24:01 2026`.
pub async fn version(config: &ClamdConfig) -> Result<String, ClamdError> {
    let reply = command(config, b"zVERSION\0", config.idle_timeout).await?;
    if reply.starts_with("ClamAV ") {
        Ok(reply)
    } else {
        Err(ClamdError::UnexpectedReply(quote(&reply)))
    }
}

#[cfg(test)]
mod tests {
    use std::net::SocketAddr;

    use tokio::net::TcpListener;
    use tokio::task::JoinHandle;

    use super::*;

    /// How the fake clamd answers once it has read a whole INSTREAM.
    #[derive(Clone, Copy)]
    enum Behaviour {
        Reply(&'static str),
        /// Answer after this many content bytes, then hang up (clamd's size limit).
        LimitAt(usize, &'static str),
        Silent,
    }

    /// What the fake clamd received.
    #[derive(Debug, Default)]
    struct Received {
        command: Vec<u8>,
        frames: Vec<usize>,
        content: Vec<u8>,
        terminated: bool,
    }

    async fn fake_clamd(behaviour: Behaviour) -> (SocketAddr, JoinHandle<Received>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut got = Received::default();
            let mut command = [0u8; 10];
            sock.read_exact(&mut command).await.unwrap();
            got.command = command.to_vec();
            loop {
                let len = sock.read_u32().await.unwrap() as usize;
                if len == 0 {
                    got.terminated = true;
                    break;
                }
                let mut frame = vec![0u8; len];
                sock.read_exact(&mut frame).await.unwrap();
                got.frames.push(len);
                got.content.extend_from_slice(&frame);
                if let Behaviour::LimitAt(max, reply) = behaviour
                    && got.content.len() >= max
                {
                    sock.write_all(reply.as_bytes()).await.unwrap();
                    return got;
                }
            }
            match behaviour {
                Behaviour::Reply(reply) | Behaviour::LimitAt(_, reply) => {
                    sock.write_all(reply.as_bytes()).await.unwrap();
                }
                Behaviour::Silent => tokio::time::sleep(Duration::from_secs(5)).await,
            }
            got
        });
        (addr, handle)
    }

    fn config(addr: SocketAddr) -> ClamdConfig {
        ClamdConfig {
            host: addr.ip().to_string(),
            port: addr.port(),
            idle_timeout: Duration::from_secs(2),
            scan_timeout: Duration::from_millis(300),
        }
    }

    fn content(len: usize) -> Vec<u8> {
        (0..len).map(|i| u8::try_from(i % 251).unwrap()).collect()
    }

    #[tokio::test]
    async fn clean_stream_sends_exact_frames_and_terminator() {
        let (addr, server) = fake_clamd(Behaviour::Reply("stream: OK\0")).await;
        let data = content(MAX_FRAME * 2 + 123);
        let verdict = scan_stream(&config(addr), &mut data.as_slice()).await.unwrap();
        assert_eq!(verdict, ScanVerdict::Clean);

        let got = server.await.unwrap();
        assert_eq!(got.command, b"zINSTREAM\0");
        assert_eq!(got.content, data);
        assert!(got.terminated);
        assert!(got.frames.iter().all(|&len| len <= MAX_FRAME), "{:?}", got.frames);
    }

    #[tokio::test]
    async fn infected_stream_reports_the_signature() {
        let (addr, server) = fake_clamd(Behaviour::Reply("stream: Eicar-Test-Signature FOUND\0")).await;
        let data = b"X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*".to_vec();
        let verdict = scan_stream(&config(addr), &mut data.as_slice()).await.unwrap();
        assert_eq!(verdict, ScanVerdict::Infected("Eicar-Test-Signature".into()));
        assert_eq!(server.await.unwrap().content, data);
    }

    #[tokio::test]
    async fn size_limit_reply_mid_stream_is_too_large() {
        let reply = "INSTREAM size limit exceeded. ERROR\0";
        let (addr, server) = fake_clamd(Behaviour::LimitAt(MAX_FRAME, reply)).await;
        let data = content(MAX_FRAME * 64);
        let verdict = scan_stream(&config(addr), &mut data.as_slice()).await.unwrap();
        assert_eq!(verdict, ScanVerdict::TooLarge);
        assert!(!server.await.unwrap().terminated);
    }

    #[tokio::test]
    async fn silent_server_times_out_waiting_for_the_verdict() {
        let (addr, _server) = fake_clamd(Behaviour::Silent).await;
        let err = scan_stream(&config(addr), &mut b"hello".as_slice())
            .await
            .unwrap_err();
        assert!(matches!(err, ClamdError::VerdictTimeout(_)), "{err:?}");
    }

    #[tokio::test]
    async fn unknown_reply_is_an_error() {
        let (addr, _server) = fake_clamd(Behaviour::Reply("stream: what\0")).await;
        let err = scan_stream(&config(addr), &mut b"hello".as_slice())
            .await
            .unwrap_err();
        assert!(
            matches!(err, ClamdError::UnexpectedReply(ref r) if r == "stream: what"),
            "{err:?}"
        );
    }

    #[tokio::test]
    async fn refused_connection_is_a_connect_error() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        drop(listener);
        let err = scan_stream(&config(addr), &mut b"hello".as_slice())
            .await
            .unwrap_err();
        assert!(matches!(err, ClamdError::Connect(_)), "{err:?}");
        assert!(!ping(&config(addr)).await);
    }

    async fn one_shot(expect: &'static [u8], reply: &'static [u8]) -> SocketAddr {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut got = vec![0u8; expect.len()];
            sock.read_exact(&mut got).await.unwrap();
            assert_eq!(got, expect);
            sock.write_all(reply).await.unwrap();
        });
        addr
    }

    #[tokio::test]
    async fn ping_and_version() {
        assert!(ping(&config(one_shot(b"zPING\0", b"PONG\0").await)).await);
        assert!(!ping(&config(one_shot(b"zPING\0", b"NOPE\0").await)).await);

        let version_reply = b"ClamAV 1.4.1/27490/Tue Dec 16 09:24:01 2026\0";
        let addr = one_shot(b"zVERSION\0", version_reply).await;
        assert_eq!(
            version(&config(addr)).await.unwrap(),
            "ClamAV 1.4.1/27490/Tue Dec 16 09:24:01 2026"
        );
        let addr = one_shot(b"zVERSION\0", b"garbage\0").await;
        assert!(matches!(
            version(&config(addr)).await,
            Err(ClamdError::UnexpectedReply(_))
        ));
    }

    #[test]
    fn replies_parse_like_typescript() {
        assert_eq!(parse_scan_reply("stream: OK").unwrap(), ScanVerdict::Clean);
        assert_eq!(
            parse_scan_reply("stream: Win.Test.EICAR_HDB-1 FOUND").unwrap(),
            ScanVerdict::Infected("Win.Test.EICAR_HDB-1".into())
        );
        assert_eq!(
            parse_scan_reply("INSTREAM size limit exceeded. ERROR").unwrap(),
            ScanVerdict::TooLarge
        );
        assert!(parse_scan_reply("stream:  FOUND").is_err());
        assert!(parse_scan_reply("size limit exceeded").is_err());
        assert_eq!(reply_text(b"  PONG\0trailing"), "PONG");
    }
}
