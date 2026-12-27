//! Outgoing email over SMTP or Resend (R7.6; port of `lib/email.ts`).
//!
//! Configured by `EMAIL_FROM` plus `RESEND_API_KEY` (Resend HTTP API, preferred) or
//! `SMTP_URL` (any SMTP server). Callers check whether email is enabled first; sending while
//! unconfigured is a user-facing `BAD_REQUEST`, and delivery failures are a generic
//! `INTERNAL` with the cause logged.
//!
//! The share-link and OTP templates are askama ports of the TypeScript ones and render
//! byte-identical subject, HTML and text (pinned by `backend/fixtures/crypto.json`).

use std::fmt;
use std::time::Duration;

use askama::Template;
use chrono::{DateTime, Utc};
use lettre::message::{Mailbox, MultiPart};
use lettre::{AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor};
use secrecy::{ExposeSecret, SecretString};

use crate::error::{AppError, AppErrorCode, AppResult};
use crate::model::ShareLinkKind;

/// Resend's send endpoint (fixed; never derived from user input, §7.9).
pub const RESEND_ENDPOINT: &str = "https://api.resend.com/emails";
/// Same budget as the TS `AbortSignal.timeout(15_000)`.
const RESEND_TIMEOUT: Duration = Duration::from_secs(15);
/// Message shown to users for any delivery failure (the cause goes to the logs).
const DELIVERY_FAILED: &str = "The email could not be sent. Try again later.";

/// How outgoing email is delivered.
#[derive(Debug)]
pub enum EmailTransport {
    /// Resend HTTP API.
    Resend {
        /// `RESEND_API_KEY`.
        api_key: SecretString,
        /// API endpoint, [`RESEND_ENDPOINT`] outside tests.
        endpoint: String,
    },
    /// Any SMTP server. `smtps://` is implicit TLS; `smtp://` upgrades with STARTTLS when the
    /// server offers it (nodemailer's behaviour) unless the URL sets `?tls=`.
    Smtp {
        /// `SMTP_URL`, credentials included.
        url: SecretString,
    },
}

/// Email settings; `None` wherever email is disabled.
#[derive(Debug)]
pub struct EmailConfig {
    /// `EMAIL_FROM`, e.g. `Anticloud <noreply@example.com>`.
    pub from: String,
    /// Delivery channel.
    pub transport: EmailTransport,
}

impl EmailConfig {
    /// Apply the `emailEnabled` rule of `lib/env.ts`: a sender plus Resend (preferred) or
    /// SMTP. Empty values count as unset, like the TS schema's preprocessing.
    #[must_use]
    pub fn from_settings(
        from: Option<String>,
        resend_api_key: Option<SecretString>,
        smtp_url: Option<SecretString>,
    ) -> Option<Self> {
        let from = from.filter(|f| !f.is_empty())?;
        let resend = resend_api_key.filter(|k| !k.expose_secret().is_empty());
        let smtp = smtp_url.filter(|u| !u.expose_secret().is_empty());
        let transport = match (resend, smtp) {
            (Some(api_key), _) => EmailTransport::Resend {
                api_key,
                endpoint: RESEND_ENDPOINT.to_owned(),
            },
            (None, Some(url)) => EmailTransport::Smtp { url },
            (None, None) => return None,
        };
        Some(Self { from, transport })
    }
}

/// One outgoing email.
#[derive(Debug, Clone)]
pub struct EmailMessage {
    /// Recipient address.
    pub to: String,
    /// Subject line.
    pub subject: String,
    /// HTML body.
    pub html: String,
    /// Plain-text alternative.
    pub text: String,
    /// Resend de-duplicates retries carrying the same key for 24 hours.
    pub idempotency_key: Option<String>,
}

/// A rendered template: everything but the recipient.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmailContent {
    /// Subject line.
    pub subject: String,
    /// HTML body.
    pub html: String,
    /// Plain-text alternative.
    pub text: String,
}

impl EmailContent {
    /// Address this content to someone.
    #[must_use]
    pub fn to(self, to: impl Into<String>, idempotency_key: Option<String>) -> EmailMessage {
        EmailMessage {
            to: to.into(),
            subject: self.subject,
            html: self.html,
            text: self.text,
            idempotency_key,
        }
    }
}

enum Transport {
    Smtp {
        transport: AsyncSmtpTransport<Tokio1Executor>,
        from: Box<Mailbox>,
    },
    Resend {
        client: reqwest::Client,
        api_key: SecretString,
        endpoint: String,
        from: String,
    },
}

/// A ready-to-use sender, built once at startup (the SMTP pool and HTTP client are reused).
pub struct Mailer {
    transport: Transport,
}

impl fmt::Debug for Mailer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let kind = match self.transport {
            Transport::Smtp { .. } => "smtp",
            Transport::Resend { .. } => "resend",
        };
        f.debug_struct("Mailer").field("transport", &kind).finish()
    }
}

/// `smtp://` without an explicit `tls` parameter gets opportunistic STARTTLS, which is what
/// nodemailer does for the same URL.
fn smtp_url_with_tls(url: &str) -> String {
    if !url.starts_with("smtp://") || url.contains("tls=") {
        return url.to_owned();
    }
    let separator = if url.contains('?') { '&' } else { '?' };
    format!("{url}{separator}tls=opportunistic")
}

fn delivery_failed(err: &dyn fmt::Display) -> AppError {
    tracing::error!(error = %err, "email delivery failed");
    AppError::new(AppErrorCode::Internal, DELIVERY_FAILED)
}

impl Mailer {
    /// Validate the configuration and build the transport.
    pub fn new(config: EmailConfig) -> AppResult<Self> {
        let transport = match config.transport {
            EmailTransport::Smtp { url } => {
                let from: Mailbox = config.from.parse().map_err(AppError::internal)?;
                let transport =
                    AsyncSmtpTransport::<Tokio1Executor>::from_url(&smtp_url_with_tls(url.expose_secret()))
                        .map_err(AppError::internal)?
                        .build();
                Transport::Smtp {
                    transport,
                    from: Box::new(from),
                }
            }
            EmailTransport::Resend { api_key, endpoint } => Transport::Resend {
                client: reqwest::Client::builder()
                    .timeout(RESEND_TIMEOUT)
                    .build()
                    .map_err(AppError::internal)?,
                api_key,
                endpoint,
                from: config.from,
            },
        };
        Ok(Self { transport })
    }

    /// Send one email (`sendEmail`). Fails with a user-safe `INTERNAL` error.
    #[tracing::instrument(skip_all)]
    pub async fn send(&self, msg: &EmailMessage) -> AppResult<()> {
        match &self.transport {
            Transport::Smtp { transport, from } => {
                let to: Mailbox = msg.to.parse().map_err(|e| delivery_failed(&e))?;
                let message = Message::builder()
                    .from((**from).clone())
                    .to(to)
                    .subject(msg.subject.clone())
                    .multipart(MultiPart::alternative_plain_html(
                        msg.text.clone(),
                        msg.html.clone(),
                    ))
                    .map_err(|e| delivery_failed(&e))?;
                transport.send(message).await.map_err(|e| delivery_failed(&e))?;
            }
            Transport::Resend {
                client,
                api_key,
                endpoint,
                from,
            } => {
                let body = serde_json::json!({
                    "from": from,
                    "to": [msg.to],
                    "subject": msg.subject,
                    "html": msg.html,
                    "text": msg.text,
                });
                let mut request = client
                    .post(endpoint)
                    .bearer_auth(api_key.expose_secret())
                    .json(&body);
                if let Some(key) = &msg.idempotency_key {
                    request = request.header("Idempotency-Key", key);
                }
                let response = request.send().await.map_err(|e| delivery_failed(&e))?;
                let status = response.status();
                if !status.is_success() {
                    let detail = response.text().await.unwrap_or_default();
                    let detail: String = detail.chars().take(300).collect();
                    return Err(delivery_failed(&format!("Resend responded {status}: {detail}")));
                }
            }
        }
        Ok(())
    }
}

/// Send through `mailer`, or fail with `BAD_REQUEST` when email is not configured
/// (`sendEmail`'s `emailEnabled` guard).
pub async fn send_email(mailer: Option<&Mailer>, msg: &EmailMessage) -> AppResult<()> {
    let Some(mailer) = mailer else {
        return Err(AppError::bad_request("Email is not configured on this server"));
    };
    mailer.send(msg).await
}

/// HTML escaper writing the same entities as the TS `escapeHtml`; registered for `.html`
/// templates in `askama.toml`.
#[derive(Debug, Clone, Copy)]
pub struct HtmlEscaper;

impl askama::filters::Escaper for HtmlEscaper {
    fn write_escaped_str<W: fmt::Write>(&self, mut dest: W, string: &str) -> fmt::Result {
        let mut last = 0;
        for (i, byte) in string.bytes().enumerate() {
            let entity = match byte {
                b'&' => "&amp;",
                b'<' => "&lt;",
                b'>' => "&gt;",
                b'"' => "&quot;",
                b'\'' => "&#39;",
                _ => continue,
            };
            dest.write_str(&string[last..i])?;
            dest.write_str(entity)?;
            last = i + 1;
        }
        dest.write_str(&string[last..])
    }
}

/// JS `String.prototype.trim` whitespace: Unicode `White_Space` minus U+0085, plus U+FEFF.
fn is_js_whitespace(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

/// `oneLine`: control-character runs become one space, then trim, then keep the first `max`
/// UTF-16 code units. A surrogate pair cut in half leaves a lone surrogate in JS, which
/// Node sends as U+FFFD; that is reproduced here.
fn one_line(value: &str, max: usize) -> String {
    let mut collapsed = String::with_capacity(value.len());
    let mut in_control = false;
    for c in value.chars() {
        if c <= '\u{1f}' || c == '\u{7f}' {
            if !in_control {
                collapsed.push(' ');
            }
            in_control = true;
        } else {
            collapsed.push(c);
            in_control = false;
        }
    }
    let mut out = String::with_capacity(collapsed.len());
    let mut units = 0;
    for c in collapsed.trim_matches(is_js_whitespace).chars() {
        let width = c.len_utf16();
        if units + width > max {
            if units < max {
                out.push('\u{fffd}');
            }
            break;
        }
        out.push(c);
        units += width;
    }
    out
}

#[derive(Template)]
#[template(path = "email/layout.html")]
struct Layout<'a> {
    title: &'a str,
    body: &'a str,
}

#[derive(Template)]
#[template(path = "email/share-link.html")]
struct ShareLinkHtml<'a> {
    sender: &'a str,
    action: &'a str,
    message: Option<&'a str>,
    url: &'a str,
    button: &'a str,
    notes: &'a [String],
}

#[derive(Template)]
#[template(path = "email/share-link.txt")]
struct ShareLinkText<'a> {
    headline: &'a str,
    message: Option<&'a str>,
    url: &'a str,
    button: &'a str,
    notes: &'a [String],
}

#[derive(Template)]
#[template(path = "email/share-otp.html")]
struct ShareOtpHtml<'a> {
    item: &'a str,
    code: &'a str,
}

#[derive(Template)]
#[template(path = "email/share-otp.txt")]
struct ShareOtpText<'a> {
    item: &'a str,
    code: &'a str,
}

fn render(template: &impl Template) -> AppResult<String> {
    template.render().map_err(AppError::internal)
}

fn layout(title: &str, body: &str) -> AppResult<String> {
    render(&Layout { title, body })
}

/// Input of [`share_link_email`] (`ShareEmailInput`).
#[derive(Debug, Clone)]
pub struct ShareEmailInput<'a> {
    /// Display name of the person sharing.
    pub sender_name: &'a str,
    /// File or folder name.
    pub item_name: &'a str,
    /// What the link points at.
    pub kind: ShareLinkKind,
    /// Full share URL.
    pub url: &'a str,
    /// Optional personal message.
    pub message: Option<&'a str>,
    /// Link expiry.
    pub expires_at: Option<DateTime<Utc>>,
    /// View cap.
    pub max_views: Option<i32>,
    /// Whether opening requires an emailed one-time code.
    pub require_otp: bool,
}

/// "Alex shared a file with you" email carrying the magic link (`shareLinkEmail`).
pub fn share_link_email(input: &ShareEmailInput<'_>) -> AppResult<EmailContent> {
    let sender = one_line(input.sender_name, 80);
    let item = one_line(input.item_name, 120);
    let action = match input.kind {
        ShareLinkKind::Request => format!("asked you to upload files to \"{item}\""),
        ShareLinkKind::Folder => format!("shared a folder with you: \"{item}\""),
        ShareLinkKind::File => format!("shared a file with you: \"{item}\""),
    };
    let button = if input.kind == ShareLinkKind::Request {
        "Upload files"
    } else {
        "Open"
    };

    let mut notes = Vec::new();
    if let Some(expires_at) = input.expires_at {
        notes.push(format!(
            "The link expires on {} (universal time, UTC).",
            expires_at.format("%-d %B %Y at %H:%M")
        ));
    }
    match input.max_views {
        Some(1) => notes.push(
            "The link works once; after opening it stays available in that browser for 12 hours.".to_owned(),
        ),
        Some(n) => notes.push(format!("The link can be opened {n} times.")),
        None => {}
    }
    if input.require_otp {
        notes.push(
            "No account is needed. You will be asked for a one-time code sent to this address.".to_owned(),
        );
    } else {
        notes.push(
            "No account is needed. Do not forward this email: anyone with the link can use it.".to_owned(),
        );
    }

    let message = input.message.map(|m| one_line(m, 1000)).filter(|m| !m.is_empty());
    let headline = format!("{sender} {action}");
    let body = render(&ShareLinkHtml {
        sender: &sender,
        action: &action,
        message: message.as_deref(),
        url: input.url,
        button,
        notes: &notes,
    })?;
    let text = render(&ShareLinkText {
        headline: &headline,
        message: message.as_deref(),
        url: input.url,
        button,
        notes: &notes,
    })?;
    Ok(EmailContent {
        subject: one_line(&headline, 150),
        html: layout(&headline, &body)?,
        text,
    })
}

/// One-time code email for an OTP-protected share link (`shareOtpEmail`).
pub fn share_otp_email(code: &str, item_name: &str) -> AppResult<EmailContent> {
    let item = one_line(item_name, 120);
    let body = render(&ShareOtpHtml { item: &item, code })?;
    Ok(EmailContent {
        subject: format!("{code} is your Anticloud verification code"),
        html: layout("Your verification code", &body)?,
        text: render(&ShareOtpText { item: &item, code })?,
    })
}

#[cfg(test)]
mod tests {
    use serde::Deserialize;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;

    use super::*;

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Fixture {
        share_emails: Vec<ShareEmailCase>,
        otp_emails: Vec<OtpEmailCase>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct ShareEmailInputFixture {
        sender_name: String,
        item_name: String,
        kind: ShareLinkKind,
        url: String,
        message: Option<String>,
        expires_at: Option<DateTime<Utc>>,
        max_views: Option<i32>,
        require_otp: bool,
    }

    #[derive(Deserialize)]
    struct Output {
        subject: String,
        html: String,
        text: String,
    }

    #[derive(Deserialize)]
    struct ShareEmailCase {
        input: ShareEmailInputFixture,
        output: Output,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct OtpInput {
        code: String,
        item_name: String,
    }

    #[derive(Deserialize)]
    struct OtpEmailCase {
        input: OtpInput,
        output: Output,
    }

    fn fixture() -> Fixture {
        serde_json::from_str(include_str!("../../../fixtures/crypto.json")).unwrap()
    }

    fn assert_same(content: &EmailContent, expected: &Output) {
        assert_eq!(content.subject, expected.subject);
        assert_eq!(content.text, expected.text);
        assert_eq!(content.html, expected.html);
    }

    fn share_input(case: &ShareEmailInputFixture) -> ShareEmailInput<'_> {
        ShareEmailInput {
            sender_name: &case.sender_name,
            item_name: &case.item_name,
            kind: case.kind,
            url: &case.url,
            message: case.message.as_deref(),
            expires_at: case.expires_at,
            max_views: case.max_views,
            require_otp: case.require_otp,
        }
    }

    #[test]
    fn share_link_emails_match_the_reference_texts() {
        for case in &fixture().share_emails {
            let content = share_link_email(&share_input(&case.input)).unwrap();
            assert_same(&content, &case.output);
        }
    }

    #[test]
    fn otp_emails_match_typescript() {
        for case in &fixture().otp_emails {
            let content = share_otp_email(&case.input.code, &case.input.item_name).unwrap();
            assert_same(&content, &case.output);
        }
    }

    #[test]
    fn one_line_follows_js_semantics() {
        assert_eq!(one_line("  a\u{0}\u{1}b\r\nc\u{7f}  ", 120), "a b c");
        assert_eq!(one_line("\u{feff} x \u{a0}", 120), "x");
        assert_eq!(one_line("abcdef", 3), "abc");
        assert_eq!(one_line("a😀b", 2), "a\u{fffd}");
        assert_eq!(one_line("a😀b", 3), "a😀");
    }

    #[test]
    fn config_follows_the_email_enabled_rule() {
        let secret = |s: &str| Some(SecretString::from(s.to_owned()));
        assert!(EmailConfig::from_settings(None, secret("re_x"), None).is_none());
        assert!(EmailConfig::from_settings(Some("a@b.c".into()), None, secret("")).is_none());
        let resend =
            EmailConfig::from_settings(Some("a@b.c".into()), secret("re_x"), secret("smtp://h")).unwrap();
        assert!(matches!(resend.transport, EmailTransport::Resend { .. }));
        let smtp = EmailConfig::from_settings(Some("a@b.c".into()), secret(""), secret("smtp://h")).unwrap();
        assert!(matches!(smtp.transport, EmailTransport::Smtp { .. }));
        assert_eq!(smtp_url_with_tls("smtp://h:25"), "smtp://h:25?tls=opportunistic");
        assert_eq!(
            smtp_url_with_tls("smtp://h?tls=required"),
            "smtp://h?tls=required"
        );
        assert_eq!(smtp_url_with_tls("smtps://h"), "smtps://h");
    }

    #[tokio::test]
    async fn disabled_email_is_a_bad_request() {
        let content = share_otp_email("123456", "x").unwrap().to("a@example.com", None);
        let err = send_email(None, &content).await.unwrap_err();
        assert_eq!(err.code(), AppErrorCode::BadRequest);
    }

    /// Minimal HTTP/1.1 server answering one request; returns the raw request.
    async fn fake_resend(status: &'static str) -> (String, tokio::task::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/emails", listener.local_addr().unwrap());
        let handle = tokio::spawn(async move {
            let (sock, _) = listener.accept().await.unwrap();
            let mut reader = BufReader::new(sock);
            let mut head = String::new();
            let mut content_length = 0;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).await.unwrap();
                if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    content_length = value.trim().parse().unwrap();
                }
                head.push_str(&line);
                if line == "\r\n" {
                    break;
                }
            }
            let mut body = vec![0u8; content_length];
            reader.read_exact(&mut body).await.unwrap();
            let response = format!("HTTP/1.1 {status}\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{{}}");
            reader.get_mut().write_all(response.as_bytes()).await.unwrap();
            head + &String::from_utf8(body).unwrap()
        });
        (endpoint, handle)
    }

    fn resend_mailer(endpoint: String) -> Mailer {
        Mailer::new(EmailConfig {
            from: "Anticloud <noreply@example.com>".into(),
            transport: EmailTransport::Resend {
                api_key: SecretString::from("re_test_key".to_owned()),
                endpoint,
            },
        })
        .unwrap()
    }

    #[tokio::test]
    async fn resend_request_matches_the_typescript_call() {
        let (endpoint, server) = fake_resend("200 OK").await;
        let msg = share_otp_email("482913", "Q4.pdf")
            .unwrap()
            .to("jane@example.com", Some("otp-1".into()));
        resend_mailer(endpoint).send(&msg).await.unwrap();

        let request = server.await.unwrap();
        let lower = request.to_ascii_lowercase();
        assert!(request.starts_with("POST /emails HTTP/1.1\r\n"), "{request}");
        assert!(lower.contains("authorization: bearer re_test_key\r\n"));
        assert!(lower.contains("idempotency-key: otp-1\r\n"));
        assert!(lower.contains("content-type: application/json\r\n"));
        let body: serde_json::Value =
            serde_json::from_str(&request[request.find("\r\n\r\n").unwrap() + 4..]).unwrap();
        assert_eq!(
            body,
            serde_json::json!({
                "from": "Anticloud <noreply@example.com>",
                "to": ["jane@example.com"],
                "subject": msg.subject,
                "html": msg.html,
                "text": msg.text,
            })
        );
    }

    #[tokio::test]
    async fn resend_errors_are_user_safe() {
        let (endpoint, _server) = fake_resend("422 Unprocessable Entity").await;
        let msg = share_otp_email("1", "x").unwrap().to("jane@example.com", None);
        let err = resend_mailer(endpoint).send(&msg).await.unwrap_err();
        assert_eq!(err.code(), AppErrorCode::Internal);
        assert_eq!(err.message(), DELIVERY_FAILED);
    }

    /// Delivers through the dev mailpit (`TEST_SMTP_URL`) and reads the message back from its
    /// API on port 8025 of the same host. Skipped when `TEST_SMTP_URL` is unset.
    #[tokio::test]
    async fn smtp_delivers_share_email_to_mailpit() {
        let Ok(smtp_url) = std::env::var("TEST_SMTP_URL") else {
            eprintln!("TEST_SMTP_URL unset; skipping mailpit delivery test");
            return;
        };
        let host = smtp_url
            .split("://")
            .nth(1)
            .and_then(|rest| rest.split([':', '/', '?']).next())
            .unwrap()
            .to_owned();
        let api = format!("http://{host}:8025/api/v1");
        let mut id = [0u8; 8];
        rand::fill(&mut id);
        let to = format!("rust-email-{}@example.com", hex::encode(id));

        let case = &fixture().share_emails[0];
        let content = share_link_email(&share_input(&case.input)).unwrap();
        let mailer = Mailer::new(EmailConfig {
            from: "Anticloud <noreply@example.com>".into(),
            transport: EmailTransport::Smtp {
                url: SecretString::from(smtp_url),
            },
        })
        .unwrap();
        mailer.send(&content.clone().to(&to, None)).await.unwrap();

        let client = reqwest::Client::new();
        let search = format!("to:\"{to}\"");
        let query = percent_encoding::utf8_percent_encode(&search, percent_encoding::NON_ALPHANUMERIC);
        let mut found = serde_json::Value::Null;
        for _ in 0..50 {
            let list: serde_json::Value = client
                .get(format!("{api}/search?query={query}"))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            if let Some(first) = list["messages"].as_array().and_then(|m| m.first()) {
                found = first.clone();
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let id = found["ID"]
            .as_str()
            .expect("message delivered to mailpit")
            .to_owned();
        let message: serde_json::Value = client
            .get(format!("{api}/message/{id}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let _ = client
            .delete(format!("{api}/messages"))
            .json(&serde_json::json!({ "IDs": [id] }))
            .send()
            .await;

        assert_eq!(message["Subject"], content.subject);
        assert_eq!(message["From"]["Address"], "noreply@example.com");
        assert_eq!(message["To"][0]["Address"], to.as_str());
        let unix = |field: &str| {
            message[field]
                .as_str()
                .unwrap()
                .replace("\r\n", "\n")
                .trim_end()
                .to_owned()
        };
        assert_eq!(unix("HTML"), content.html);
        assert_eq!(unix("Text"), content.text);
    }
}
