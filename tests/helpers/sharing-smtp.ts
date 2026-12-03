import { createServer, type Server, type Socket } from "node:net";

/**
 * A minimal, real SMTP receiver on 127.0.0.1 for the share-by-email tests.
 * It speaks just enough RFC 5321 (EHLO/HELO, MAIL, RCPT, DATA, RSET, NOOP,
 * QUIT) for nodemailer to deliver plain-text SMTP without TLS or auth, and
 * keeps every accepted message. Recipients listed in `rejectRecipients` get a
 * permanent 550, so delivery failures can be exercised without any external
 * service.
 */
export interface ReceivedMail {
  from: string;
  to: string[];
  /** Raw DATA payload (headers + body, dot-unstuffed). */
  raw: string;
}

export interface SmtpSink {
  port: number;
  url: string;
  messages: ReceivedMail[];
  rejectRecipients: Set<string>;
  /** Decoded text of the message (quoted-printable soft breaks undone). */
  text(mail: ReceivedMail): string;
  close(): Promise<void>;
}

function decodeQuotedPrintable(input: string): string {
  const joined = input.replace(/=\r?\n/g, "");
  const bytes: number[] = [];
  for (let i = 0; i < joined.length; i++) {
    const c = joined[i];
    if (c === "=" && /^[0-9A-F]{2}$/i.test(joined.slice(i + 1, i + 3))) {
      bytes.push(parseInt(joined.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(...Buffer.from(c, "utf8"));
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

export async function startSmtpSink(): Promise<SmtpSink> {
  const messages: ReceivedMail[] = [];
  const rejectRecipients = new Set<string>();
  const sockets = new Set<Socket>();

  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.setEncoding("utf8");
    let buffer = "";
    let inData = false;
    let current: ReceivedMail = { from: "", to: [], raw: "" };
    const reply = (line: string) => socket.write(`${line}\r\n`);
    reply("220 sink.test ESMTP ready");

    socket.on("data", (chunk: string) => {
      buffer += chunk;
      while (true) {
        if (inData) {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end === -1) return;
          current.raw = buffer.slice(0, end).replace(/^\.\./gm, ".");
          buffer = buffer.slice(end + 5);
          inData = false;
          messages.push(current);
          current = { from: "", to: [], raw: "" };
          reply("250 OK queued");
          continue;
        }
        const nl = buffer.indexOf("\r\n");
        if (nl === -1) return;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 2);
        const verb = line.slice(0, 4).toUpperCase();
        if (verb === "EHLO") {
          socket.write("250-sink.test\r\n250-8BITMIME\r\n250 SMTPUTF8\r\n");
        } else if (verb === "HELO") {
          reply("250 sink.test");
        } else if (verb === "MAIL") {
          current = { from: /<([^>]*)>/.exec(line)?.[1] ?? "", to: [], raw: "" };
          reply("250 OK");
        } else if (verb === "RCPT") {
          const to = /<([^>]*)>/.exec(line)?.[1] ?? "";
          if (rejectRecipients.has(to.toLowerCase())) {
            reply("550 5.1.1 Mailbox unavailable");
          } else {
            current.to.push(to);
            reply("250 OK");
          }
        } else if (verb === "DATA") {
          inData = true;
          reply("354 End data with <CR><LF>.<CR><LF>");
        } else if (verb === "RSET") {
          current = { from: "", to: [], raw: "" };
          reply("250 OK");
        } else if (verb === "NOOP") {
          reply("250 OK");
        } else if (verb === "QUIT") {
          reply("221 Bye");
          socket.end();
          return;
        } else {
          reply("502 Command not implemented");
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("SMTP sink failed to bind");

  return {
    port: address.port,
    url: `smtp://127.0.0.1:${address.port}`,
    messages,
    rejectRecipients,
    text: (mail) => decodeQuotedPrintable(mail.raw),
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}
