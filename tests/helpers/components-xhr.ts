import { act } from "@testing-library/react";

/**
 * Minimal controllable XMLHttpRequest for component tests of XHR uploads.
 * Install with `vi.stubGlobal("XMLHttpRequest", FakeXhr)`; every instance is
 * recorded in `FakeXhr.instances` and the test decides how it completes.
 */
export class FakeXhr {
  static instances: FakeXhr[] = [];
  static reset() {
    FakeXhr.instances = [];
  }
  static get last(): FakeXhr {
    const x = FakeXhr.instances.at(-1);
    if (!x) throw new Error("no XMLHttpRequest was opened");
    return x;
  }

  method = "";
  url = "";
  headers: Record<string, string> = {};
  responseHeaders: Record<string, string> = {};
  body: unknown = undefined;
  sent = false;
  aborted = false;
  status = 0;
  responseText = "";
  upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = {
    onprogress: null,
  };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor() {
    FakeXhr.instances.push(this);
  }
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }
  getResponseHeader(name: string): string | null {
    return this.responseHeaders[name.toLowerCase()] ?? null;
  }
  send(body?: unknown) {
    this.body = body;
    this.sent = true;
  }
  abort() {
    this.aborted = true;
  }

  progress(loaded: number, total: number) {
    act(() => this.upload.onprogress?.({ lengthComputable: true, loaded, total }));
  }
  /** Complete the request; response header names are lower-case. */
  respond(status: number, body: unknown = "", headers: Record<string, string> = {}) {
    this.responseHeaders = headers;
    this.status = status;
    this.responseText = typeof body === "string" ? body : JSON.stringify(body);
    act(() => this.onload?.());
  }
  fail() {
    act(() => this.onerror?.());
  }
}
