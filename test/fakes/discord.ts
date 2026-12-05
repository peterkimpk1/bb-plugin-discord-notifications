/**
 * A fake Discord gateway and a fake Discord HTTP transport. No test talks to Discord.
 */
import type { SocketFactory, SocketLike } from '../../src/bot/gateway.ts';

type Payload = { op: number; d?: unknown; s?: number | null; t?: string | null };
export const BOT_USER = { id: '999999999999999999', username: 'factory-bot' };

export class FakeSocket implements SocketLike {
  onopen: SocketLike['onopen'] = null;
  onmessage: SocketLike['onmessage'] = null;
  onclose: SocketLike['onclose'] = null;
  onerror: SocketLike['onerror'] = null;
  readonly sent: Payload[] = [];
  closedWith: number | null = null;
  readonly url: string;
  private readonly gw: FakeGateway;
  constructor(url: string, gw: FakeGateway) {
    this.url = url;
    this.gw = gw;
    if (gw.hello) queueMicrotask(() => this.push({ op: 10, d: { heartbeat_interval: gw.heartbeatMs } }));
  }
  send(data: string) { const p = JSON.parse(data) as Payload; this.sent.push(p); this.gw.received(this, p); }
  close(code?: number) {
    if (this.closedWith !== null) return;
    this.closedWith = code ?? 1000;
    this.onclose?.({ code: this.closedWith, reason: '' });
  }
  push(p: Payload) { this.onmessage?.({ data: JSON.stringify(p) }); }
  serverClose(code: number) { this.closedWith = code; this.onclose?.({ code, reason: '' }); }
}

export class FakeGateway {
  readonly sockets: FakeSocket[] = [];
  seq = 0;
  ack = true;
  heartbeatMs = 60_000;
  /** False: a new connection opens and says nothing. */
  hello = true;
  /** Every dispatch so far, so a resume can replay the ones after the client's sequence. */
  readonly log: { s: number; t: string; d: unknown }[] = [];
  /** A resume replays events from here on, to model a restart that missed them. */
  replayFrom: number | null = null;
  readonly factory: SocketFactory = url => { const s = new FakeSocket(url, this); this.sockets.push(s); return s; };
  get current() { return this.sockets.at(-1)!; }
  sent(op: number) { return this.sockets.flatMap(s => s.sent.filter(p => p.op === op)); }

  received(socket: FakeSocket, p: Payload) {
    if (p.op === 2) this.dispatch('READY', { session_id: 'sess-1', resume_gateway_url: 'wss://resume.test', user: BOT_USER }, socket);
    if (p.op === 6) {
      const from = this.replayFrom ?? ((p.d as { seq: number | null }).seq ?? 0);
      for (const e of this.log.filter(e => e.s > from && e.t !== 'READY' && e.t !== 'RESUMED')) socket.push({ op: 0, s: e.s, t: e.t, d: e.d });
      this.dispatch('RESUMED', {}, socket);
    }
    if (p.op === 1 && this.ack) socket.push({ op: 11 });
  }

  dispatch(t: string, d: unknown, socket = this.current) {
    const s = ++this.seq;
    this.log.push({ s, t, d });
    socket.push({ op: 0, s, t, d });
  }

  message(m: Record<string, unknown>) {
    this.dispatch('MESSAGE_CREATE', { channel_id: '123456789012345678', author: { id: '111111111111111111' }, type: 0, edited_timestamp: null, ...m });
  }

  async until(cond: () => boolean, ms = 2000) {
    const end = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > end) throw new Error('timed out waiting for the fake gateway');
      await new Promise(r => setTimeout(r, 2));
    }
  }
}

export interface DiscordCall {
  method: string; host: string; path: string; body: Record<string, unknown> | null; auth: string | null; files: string[];
  /** The whole URL and the redirect mode, for requests to the attachment hosts. */
  url: string; redirect: RequestRedirect | null;
}

/** Discord's attachment hosts. The fake serves what a test put in `cdn`, by path, and 404 for the rest. */
const CDN = /^(?:cdn\.discordapp\.com|media\.discordapp\.net)$/;

/**
 * The REST side: gateway URL, threads from messages (the thread id is the message id) and messages.
 * Any other host answers here too, so a request the plugin should never make is recorded, not sent.
 */
export function fakeDiscordHttp() {
  const calls: DiscordCall[] = [];
  /** What the attachment hosts serve, by path: bytes, or a response made per request. */
  const cdn = new Map<string, Uint8Array | ((call: DiscordCall) => Response)>();
  /** While set, a matching request never answers: it settles only when its signal aborts, like a stalled connection. */
  /** `dead`: a matching request never settles at all, even when its signal aborts, like a call into code that ignores cancellation. */
  /** `clock`: Discord's own time, which it stamps on its answers. A test sets it apart from the plugin's machine's clock. */
  /** `types`: Discord's channel type for an id a test names. Otherwise an id is a text channel (0), or a public thread (11) once a thread was started on that message. */
  const control: { hang: RegExp | null; dead: RegExp | null; respond: ((call: DiscordCall) => Response | Promise<Response> | undefined) | null; clock: () => number; types: Map<string, number> } = { hang: null, dead: null, respond: null, clock: () => Date.now(), types: new Map() };
  /** Threads started under a message: each has its message's id, and the channel it is in. */
  const started = new Map<string, string>();
  const typeOf = (id: string) => control.types.get(id) ?? (started.has(id) ? 11 : 0);
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetch: typeof globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const parsed = new URL(String(url));
    const host = parsed.hostname;
    const path = parsed.pathname.replace('/api/v10', '');
    const method = init?.method ?? 'GET';
    const headers = (init?.headers ?? {}) as Record<string, string>;
    // A multipart body carries the JSON in payload_json and one part per file.
    let body: Record<string, unknown> | null = null;
    const files: string[] = [];
    if (typeof init?.body === 'string') body = JSON.parse(init.body) as Record<string, unknown>;
    else if (init?.body instanceof FormData) {
      const json = init.body.get('payload_json');
      body = JSON.parse(typeof json === 'string' ? json : await (json as Blob).text()) as Record<string, unknown>;
      for (const [key, value] of init.body.entries()) if (key.startsWith('files[')) files.push((value as File).name);
    }
    calls.push({ method, host, path, body, auth: headers.Authorization ?? null, files, url: parsed.href, redirect: init?.redirect ?? null });
    if (control.dead?.test(path)) return new Promise<Response>(() => undefined);
    if (control.hang?.test(path)) {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) return;
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    const scripted = control.respond?.(calls.at(-1)!);
    if (scripted) return scripted;
    if (CDN.test(host)) {
      const served = cdn.get(path);
      if (!served) return new Response('Not Found', { status: 404 });
      return typeof served === 'function' ? served(calls.at(-1)!) : new Response(served.slice(), { status: 200, headers: { 'content-length': String(served.length) } });
    }
    // The public gateway read: no token, and Discord's time in the `Date` header, in whole seconds.
    if (path === '/gateway') return new Response(JSON.stringify({ url: 'wss://gateway.test' }), { status: 200, headers: { 'content-type': 'application/json', date: new Date(control.clock()).toUTCString() } });
    if (path === '/gateway/bot') return json({ url: 'wss://gateway.test', shards: 1, session_start_limit: { total: 1000, remaining: 990, reset_after: 1000, max_concurrency: 1 } });
    const thread = path.match(/^\/channels\/(\d+)\/messages\/(\d+)\/threads$/);
    if (thread) {
      // As Discord does: a thread is started under a message in a text or announcement channel, never in a thread.
      if (![0, 5].includes(typeOf(thread[1]!))) return json({ message: 'Cannot execute action on this channel type', code: 50024 }, 400);
      started.set(thread[2]!, thread[1]!);
      return json({ id: thread[2], type: 11, parent_id: thread[1] });
    }
    const channel = method === 'GET' && path.match(/^\/channels\/(\d+)$/);
    if (channel) return json({ id: channel[1], type: typeOf(channel[1]!), ...(started.has(channel[1]!) ? { parent_id: started.get(channel[1]!) } : {}) });
    const post = path.match(/^\/channels\/(\d+)\/messages$/);
    if (post) return json({ id: String(800000000000000000n + BigInt(calls.length)), channel_id: post[1] });
    const edit = method === 'PATCH' && path.match(/^\/channels\/(\d+)\/messages\/(\d+)$/);
    if (edit) return json({ id: edit[2], channel_id: edit[1] });
    return json({ message: 'Unknown route', code: 0 }, 404);
  }) as typeof fetch;
  return {
    calls, fetch, control, cdn,
    /** Requests to Discord's attachment hosts, and to any host that is not Discord's API or Jev. */
    downloads: () => calls.filter(c => c.host !== 'discord.com' && c.host !== 'api.typesafe.ai'),
    threads: () => calls.filter(c => c.path.endsWith('/threads')),
    replies: () => calls.filter(c => c.method === 'POST' && /^\/channels\/\d+\/messages$/.test(c.path))
      .map(c => ({ thread: c.path.split('/')[2]!, content: String(c.body?.content ?? ''), body: c.body!, files: c.files })),
    edits: () => calls.filter(c => c.method === 'PATCH' && /^\/channels\/\d+\/messages\/\d+$/.test(c.path))
      .map(c => ({ thread: c.path.split('/')[2]!, message: c.path.split('/')[4]!, body: c.body! })),
  };
}
