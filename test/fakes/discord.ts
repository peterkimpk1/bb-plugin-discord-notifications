/**
 * A fake Discord gateway and a fake Discord HTTP transport. No test talks to Discord.
 */
import type { SocketFactory, SocketLike } from '../../src/bot/gateway.ts';

type Payload = { op: number; d?: unknown; s?: number | null; t?: string | null };
export const BOT_USER = { id: '999999999999999999', username: 'factory-bot' };
/** The one Discord server the fake knows: presses come from it, and threads it starts are in it. */
export const GUILD_ID = '666666666666666666';

export class FakeSocket implements SocketLike {
  onopen: SocketLike['onopen'] = null;
  onmessage: SocketLike['onmessage'] = null;
  onclose: SocketLike['onclose'] = null;
  onerror: SocketLike['onerror'] = null;
  readonly sent: Payload[] = [];
  closedWith: number | null = null;
  /** The intents of its session; null until it identified or resumed. */
  intents: number | null = null;
  /** Its session is READY or RESUMED: Discord sends it events from then until it closes. */
  live = false;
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
    this.live = false;
    this.onclose?.({ code: this.closedWith, reason: '' });
  }
  push(p: Payload) { this.onmessage?.({ data: JSON.stringify(p) }); }
  serverClose(code: number) { this.closedWith = code; this.live = false; this.onclose?.({ code, reason: '' }); }
}

/** The Message Content intent: without it Discord blanks the text of a message that does not mention the bot. */
const MESSAGE_CONTENT = 1 << 15;

export class FakeGateway {
  readonly sockets: FakeSocket[] = [];
  seq = 0;
  /** Each session's intents, by id: a resume keeps the ones its session identified with. */
  readonly sessions = new Map<string, number>();
  ack = true;
  heartbeatMs = 60_000;
  /** False: a new connection opens and says nothing. */
  hello = true;
  /** The servers the bot is in, as Discord's READY lists them: each one sent with GUILD_CREATE, until a GUILD_DELETE. */
  readonly guilds = new Set<string>();
  /** Every dispatch so far, so a resume can replay the ones after the client's sequence. */
  readonly log: { s: number; t: string; d: unknown }[] = [];
  /** A resume replays events from here on, to model a restart that missed them. */
  replayFrom: number | null = null;
  /** The bot has no Message Content intent in the developer portal: an Identify asking for it is closed with 4014. */
  refuseContent = false;
  readonly factory: SocketFactory = url => { const s = new FakeSocket(url, this); this.sockets.push(s); return s; };
  get current() { return this.sockets.at(-1)!; }
  sent(op: number) { return this.sockets.flatMap(s => s.sent.filter(p => p.op === op)); }

  received(socket: FakeSocket, p: Payload) {
    if (p.op === 2) {
      if (this.refuseContent && ((p.d as { intents: number }).intents & MESSAGE_CONTENT) !== 0) { socket.serverClose(4014); return; }
      const id = `sess-${this.sessions.size + 1}`;
      socket.intents = (p.d as { intents: number }).intents;
      this.sessions.set(id, socket.intents);
      socket.live = true;
      this.dispatch('READY', { session_id: id, resume_gateway_url: 'wss://resume.test', user: BOT_USER, guilds: [...this.guilds].map(g => ({ id: g, unavailable: true })) }, socket);
    }
    if (p.op === 6) {
      socket.intents = this.sessions.get((p.d as { session_id: string }).session_id) ?? null;
      const from = this.replayFrom ?? ((p.d as { seq: number | null }).seq ?? 0);
      for (const e of this.log.filter(e => e.s > from && e.t !== 'READY' && e.t !== 'RESUMED')) socket.push({ op: 0, s: e.s, t: e.t, d: this.as(socket, e.t, e.d) });
      socket.live = true;
      this.dispatch('RESUMED', {}, socket);
    }
    if (p.op === 1 && this.ack) socket.push({ op: 11 });
  }

  /**
   * Sends an event to `socket`, or to every open socket whose session is live, as Discord sends an
   * event to every session. With none live it is only logged: a resume replays it, and a new session
   * never sees it.
   */
  dispatch(t: string, d: unknown, socket?: FakeSocket) {
    const s = ++this.seq;
    const g = d as { id?: string; unavailable?: boolean };
    if (t === 'GUILD_CREATE' && g.id) this.guilds.add(g.id);
    if (t === 'GUILD_DELETE' && g.id && !g.unavailable) this.guilds.delete(g.id);
    this.log.push({ s, t, d });
    for (const to of socket ? [socket] : this.sockets.filter(x => x.live && x.closedWith === null)) to.push({ op: 0, s, t, d: this.as(to, t, d) });
  }

  /** The event as this socket's session gets it: without Message Content, an unmentioned message has no text. */
  private as(socket: FakeSocket, t: string, d: unknown): unknown {
    if ((t !== 'MESSAGE_CREATE' && t !== 'MESSAGE_UPDATE') || socket.intents === null || (socket.intents & MESSAGE_CONTENT) !== 0) return d;
    const m = d as { mentions?: { id: string }[] };
    return (m.mentions ?? []).some(u => u.id === BOT_USER.id) ? d : { ...(d as object), content: '' };
  }

  /**
   * A message that mentions the bot unless it says who it mentions: channels answer only a mention by
   * default. Pass `mentions: []` for a message that does not mention the bot.
   */
  message(m: Record<string, unknown>) {
    const mention = m.mentions === undefined ? { mentions: [{ id: BOT_USER.id }], content: `<@${BOT_USER.id}> ${String(m.content ?? '')}` } : {};
    this.dispatch('MESSAGE_CREATE', { channel_id: '123456789012345678', author: { id: '111111111111111111' }, type: 0, edited_timestamp: null, ...m, ...mention });
  }

  /**
   * A button press on a message, as Discord's gateway delivers it (INTERACTION_CREATE, type 3). Who
   * pressed it comes from `member.user.id`, as in a server. Pass `user` for anyone other than Peter.
   */
  interaction(i: { id?: string; token?: string; channel: string; message: string; custom: string; user?: string; name?: string }) {
    const id = i.id ?? String(900000000000000000n + BigInt(++this.pressed));
    this.dispatch('INTERACTION_CREATE', {
      id, application_id: '555555555555555555', type: 3, token: i.token ?? `itok-${id}`, version: 1,
      guild_id: GUILD_ID, channel_id: i.channel,
      member: { user: { id: i.user ?? '111111111111111111', username: i.name ?? 'peter' } },
      message: { id: i.message, channel_id: i.channel },
      data: { custom_id: i.custom, component_type: 2 },
    });
    return id;
  }
  private pressed = 0;

  async until(cond: () => boolean, ms = 2000) {
    const end = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > end) throw new Error('timed out waiting for the fake gateway');
      await new Promise(r => setTimeout(r, 2));
    }
  }
}

const REACTION_PATH = /^\/channels\/(\d+)\/messages\/(\d+)\/reactions\/([^/]+)\/@me$/;
const CALLBACK_PATH = /^\/interactions\/(\d+)\/([^/]+)\/callback$/;
export interface DiscordCall {
  method: string; host: string; path: string; body: Record<string, unknown> | null; auth: string | null; files: string[];
  /** The whole URL and the redirect mode, for requests to the attachment hosts. */
  url: string; redirect: RequestRedirect | null;
  /** When the request was made, on `performance.now()`'s clock. */
  at: number;
}

/** Serve a scripted history in Discord's exclusive before-ID order. */
export function historyPage<T extends { id: string }>(call: DiscordCall, messages: T[]) {
  const before = new URL(call.url).searchParams.get('before');
  return Response.json(messages.filter(m => before === null || BigInt(m.id) < BigInt(before)).slice(0, 100));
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
  const control: { hang: RegExp | null; dead: RegExp | null; respond: ((call: DiscordCall, signal?: AbortSignal | null) => Response | Promise<Response> | undefined) | null; clock: () => number; types: Map<string, number> } = { hang: null, dead: null, respond: null, clock: () => Date.now(), types: new Map() };
  /** Threads started under a message: each has its message's id, and the channel it is in. */
  const started = new Map<string, string>();
  /** Threads started with no message under them (Start Thread without Message), in order: each has an id of its own. */
  const created: { id: string; channel: string; name: string; type: number }[] = [];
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
    calls.push({ method, host, path, body, auth: headers.Authorization ?? null, files, url: parsed.href, redirect: init?.redirect ?? null, at: performance.now() });
    if (control.dead?.test(path)) return new Promise<Response>(() => undefined);
    if (control.hang?.test(path)) {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) return;
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    const scripted = control.respond?.(calls.at(-1)!, init?.signal);
    if (scripted) return scripted;
    if (CDN.test(host)) {
      const served = cdn.get(path);
      if (!served) return new Response('Not Found', { status: 404 });
      return typeof served === 'function' ? served(calls.at(-1)!) : new Response(served.slice(), { status: 200, headers: { 'content-length': String(served.length) } });
    }
    // The public gateway read: no token, and Discord's time in the `Date` header, in whole seconds.
    if (path === '/gateway') return new Response(JSON.stringify({ url: 'wss://gateway.test' }), { status: 200, headers: { 'content-type': 'application/json', 'cf-cache-status': 'MISS', date: new Date(control.clock()).toUTCString() } });
    if (path === '/gateway/bot') return json({ url: 'wss://gateway.test', shards: 1, session_start_limit: { total: 1000, remaining: 990, reset_after: 1000, max_concurrency: 1 } });
    const thread = path.match(/^\/channels\/(\d+)\/messages\/(\d+)\/threads$/);
    if (thread) {
      // As Discord does: a thread is started under a message in a text or announcement channel, never in a thread.
      if (![0, 5].includes(typeOf(thread[1]!))) return json({ message: 'Cannot execute action on this channel type', code: 50024 }, 400);
      started.set(thread[2]!, thread[1]!);
      return json({ id: thread[2], type: 11, parent_id: thread[1] });
    }
    // Start Thread without Message: a public thread (type 11) in a text channel, with an id of its own and its server's id.
    const bare = method === 'POST' && path.match(/^\/channels\/(\d+)\/threads$/);
    if (bare) {
      if (![0, 5].includes(typeOf(bare[1]!))) return json({ message: 'Cannot execute action on this channel type', code: 50024 }, 400);
      const id = String(700000000000000000n + BigInt(calls.length));
      started.set(id, bare[1]!);
      created.push({ id, channel: bare[1]!, name: String(body?.name ?? ''), type: Number(body?.type ?? 0) });
      return json({ id, type: 11, parent_id: bare[1], guild_id: GUILD_ID });
    }
    // Modify Channel: a thread the bot started is renamed.
    const rename = method === 'PATCH' && path.match(/^\/channels\/(\d+)$/);
    if (rename) return json({ id: rename[1], type: 11, name: String(body?.name ?? ''), ...(started.has(rename[1]!) ? { parent_id: started.get(rename[1]!) } : {}) });
    const channel = method === 'GET' && path.match(/^\/channels\/(\d+)$/);
    if (channel) return json({ id: channel[1], type: typeOf(channel[1]!), ...(started.has(channel[1]!) ? { parent_id: started.get(channel[1]!) } : {}) });
    const post = path.match(/^\/channels\/(\d+)\/messages$/);
    if (post) return json({ id: String(800000000000000000n + BigInt(calls.length)), channel_id: post[1] });
    const edit = method === 'PATCH' && path.match(/^\/channels\/(\d+)\/messages\/(\d+)$/);
    if (edit) return json({ id: edit[2], channel_id: edit[1] });
    if ((method === 'PUT' || method === 'DELETE') && REACTION_PATH.test(path)) return new Response(null, { status: 204 });
    // Create Interaction Response: Discord answers 204 with no body.
    if (method === 'POST' && CALLBACK_PATH.test(path)) return new Response(null, { status: 204 });
    return json({ message: 'Unknown route', code: 0 }, 404);
  }) as typeof fetch;
  return {
    calls, fetch, control, cdn,
    /** Threads the bot started with no message under them, in order. */
    created: () => [...created],
    /** Requests to Discord's attachment hosts, and to any host that is not Discord's API or Jev. */
    downloads: () => calls.filter(c => c.host !== 'discord.com' && c.host !== 'api.typesafe.ai'),
    threads: () => calls.filter(c => c.path.endsWith('/threads')),
    /** Renames of a thread (Modify Channel with a name), in order. */
    renames: () => calls.filter(c => c.method === 'PATCH' && /^\/channels\/\d+$/.test(c.path)).map(c => ({ thread: c.path.split('/')[2]!, name: String(c.body?.name ?? '') })),
    /** `message` is the id the fake answered the post with, unless a test scripted the answer. */
    replies: () => calls.flatMap((c, i) => c.method === 'POST' && /^\/channels\/\d+\/messages$/.test(c.path)
      ? [{ thread: c.path.split('/')[2]!, content: String(c.body?.content ?? ''), body: c.body!, files: c.files, message: String(800000000000000000n + BigInt(i + 1)) }] : []),
    edits: () => calls.filter(c => c.method === 'PATCH' && /^\/channels\/\d+\/messages\/\d+$/.test(c.path))
      .map(c => ({ thread: c.path.split('/')[2]!, message: c.path.split('/')[4]!, body: c.body! })),
    /** Answers to button presses (Create Interaction Response), in order, by interaction id. */
    callbacks: () => calls.flatMap(c => {
      const m = c.method === 'POST' ? c.path.match(CALLBACK_PATH) : null;
      return m ? [{ interaction: m[1]!, token: m[2]!, body: c.body!, at: c.at, auth: c.auth }] : [];
    }),
    /** Reactions the bot set (`+`) and took off (`-`), in order, with the emoji decoded. */
    reactions: (message?: string) => calls.flatMap(c => {
      const m = c.path.match(REACTION_PATH);
      if (!m || (c.method !== 'PUT' && c.method !== 'DELETE') || (message && m[2] !== message)) return [];
      return [{ channel: m[1]!, message: m[2]!, emoji: decodeURIComponent(m[3]!), add: c.method === 'PUT', sign: `${c.method === 'PUT' ? '+' : '-'}${decodeURIComponent(m[3]!)}` }];
    }),
  };
}
