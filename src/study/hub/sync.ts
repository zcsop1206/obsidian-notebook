/**
 * The Home center link (S43; docs/study/SPEC.md, Home center). The Home center is a page the
 * laptop serves on the private network; it runs this repository's own engine, so the notebook
 * and the page show the same Today off the same events. `HubSync` is the wire: it POSTs this
 * device's unacknowledged events, GETs the other devices' events into `<root>/private/log/
 * hub.jsonl` (the event store reads that folder), and GETs the hub's pack docs into
 * `<root>/private/`. `cleanHub` validates the address, `isPrivateEvent` is the event store's
 * routing rule, and `openFromHub` acts on the messages the page's frame posts.
 *
 * Everything here is pure apart from the adapter and the injected request function (Obsidian's
 * requestUrl in the plugin), so the unit tests run it against a fake vault.
 */
import type { App } from 'obsidian';
import type { NewEvent, StudyUi } from '../context';
import { isPrivateDocPath } from '../ink/model';
import { cleanDevice, parseLog, ROTATE_BYTES } from '../store/events';
import type { ContentIndex, StudyEvent } from '../types';

/* ------------------------------- the address ------------------------------- */

/** Hosts that may be reached over plain http: this computer only. Everything else must be https. */
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * The hub setting as a usable origin: trim, add `https://` when no scheme is given, drop a
 * trailing slash and any path. `https` everywhere, `http` only for this computer; credentials in
 * the address and anything unparseable are rejected ('' = no hub).
 */
export function cleanHub(v: string): string {
  let s = String(v ?? '').trim();
  if (!s) return '';
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) s = `https://${s}`;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return '';
  }
  if (u.username || u.password) return '';
  if (u.protocol === 'https:') return u.origin;
  if (u.protocol === 'http:' && LOCAL_HOSTS.has(u.hostname)) return u.origin;
  return '';
}

/* ------------------------------- private events ------------------------------- */

/**
 * The doc an event belongs to, through the index: `doc`-bearing events by their `doc`, `stage-set`
 * by its basic, a `call`/`settle` item by the problem's doc or the hook's `<doc>/<anchor>` (the
 * engine's resolveHook spellings), a `kata` by the doc holding it. Null when nothing resolves —
 * such an event counts as private (SPEC.md, Home center).
 */
function eventDoc(index: ContentIndex, e: { type?: unknown } & Record<string, unknown>): string | null {
  const s = (x: unknown) => (typeof x === 'string' && x ? x : null);
  switch (e.type) {
    case 'mark':
    case 'attempt':
    case 'rewrite-request':
    case 'rebuild-request':
    case 'fog':
    case 'drill':
    case 'open':
      return s(e.doc);
    case 'stage-set':
      return s(e.basic);
    case 'kata': {
      const k = s(e.kata);
      if (!k) return null;
      for (const d of index.docs.values()) if (d.kata && d.kata.id === k) return d.id;
      return null;
    }
    case 'call':
    case 'settle': {
      const item = s(e.item);
      if (!item) return null;
      const p = index.problems.get(item);
      if (p) return p.doc;
      const m = /^(?:thm:)?([^#/]+)[#/]/.exec(item);
      return m ? m[1] : null;
    }
    default:
      return null;
  }
}

/**
 * The event store's routing rule: an event is private when its doc lives under `<root>/private/`,
 * or when it belongs to no doc the index knows (nothing private may leak into the synced log).
 */
export function isPrivateEvent(index: ContentIndex, root: string, e: StudyEvent | NewEvent): boolean {
  const id = eventDoc(index, e as unknown as { type?: unknown } & Record<string, unknown>);
  const doc = id ? index.docs.get(id) : undefined;
  return !doc || isPrivateDocPath(root, doc.path);
}

/* ------------------------------- the wire ------------------------------- */

/** One request to the hub (register.ts runs it through requestUrl). */
export interface HubRequest {
  url: string;
  method: string;
  /** The JSON body, POST only. */
  body?: string;
}

export interface HubReply {
  status: number;
  json: unknown;
}

export type HubFetch = (r: HubRequest) => Promise<HubReply>;

/** What a sync needs from the plugin. */
export interface HubSyncOpts {
  root: () => string;
  url: () => string;
  device: () => string;
  /** Candidates to send; only this device's events ever go out (the store's full list is fine). */
  own: () => readonly StudyEvent[];
  /** Runs after other devices' events were written to the hub log, so the store reloads at once. */
  pulled?: () => void;
  /** Runs after every sync attempt, with the outcome (Today reads `online`). */
  settled?: (ok: boolean) => void;
}

/** The slice of Obsidian's DataAdapter the sync writes through. */
interface HubAdapter {
  exists(path: string): Promise<boolean>;
  mkdir(path: string): Promise<void>;
  read(path: string): Promise<string>;
  write(path: string, data: string): Promise<void>;
  list(path: string): Promise<{ files: string[]; folders: string[] }>;
  append?(path: string, data: string): Promise<void>;
  stat?(path: string): Promise<{ size?: number } | null>;
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === 'object' && !Array.isArray(x);
}

function ok2xx(r: HubReply): boolean {
  return r.status >= 200 && r.status < 300;
}

/**
 * `private/<name>.md` — the only path a hub file may name — as a path relative to the study root,
 * else null. No other folders, no nested folders, no dot games, no backslashes.
 */
function cleanFilePath(p: unknown): string | null {
  if (typeof p !== 'string') return null;
  const m = /^private\/([^/\\]+)\.md$/.exec(p);
  if (!m) return null;
  const name = m[1];
  if (name.startsWith('.') || name.includes('..')) return null;
  return `private/${name}.md`;
}

export class HubSync {
  /** True after the last sync reached the hub cleanly. */
  online = false;
  /** Event ids this session has POSTed and the hub has acknowledged. */
  private sent = new Set<string>();
  /** The files revision the hub last gave, sent back as ?rev=. */
  private rev = '';
  private inflight: Promise<boolean> | null = null;

  constructor(private app: App, private opts: HubSyncOpts, private request: HubFetch) {}

  /**
   * One sync round: send, pull events, pull files. Resolves true only when every step reached the
   * hub; any failure is silent apart from `online` turning false. Never two at once: a call while
   * one is running shares it.
   */
  sync(): Promise<boolean> {
    if (this.inflight) return this.inflight;
    const p = this.round().then(ok => this.finish(ok), () => this.finish(false));
    this.inflight = p;
    return p;
  }

  private finish(ok: boolean): boolean {
    this.inflight = null;
    this.online = ok;
    try {
      this.opts.settled?.(ok);
    } catch (e) {
      console.error('[study] hub settled listener', e);
    }
    return ok;
  }

  private root(): string {
    return this.opts.root().replace(/^\/+|\/+$/g, '');
  }

  private privDir(): string {
    const r = this.root();
    return r ? `${r}/private` : 'private';
  }

  private privLogDir(): string {
    return `${this.privDir()}/log`;
  }

  private adapter(): HubAdapter {
    return this.app.vault.adapter as unknown as HubAdapter;
  }

  private async round(): Promise<boolean> {
    const url = cleanHub(this.opts.url());
    if (!url) return false;
    const dev = cleanDevice(this.opts.device());
    // 1. this device's events the hub has not acknowledged yet.
    const out = (this.opts.own() || []).filter(
      e => isRecord(e) && e.dev === dev && typeof e.id === 'string' && e.id !== '' && !this.sent.has(e.id),
    );
    if (out.length) {
      const r = await this.request({ url: `${url}/api/study/events`, method: 'POST', body: JSON.stringify({ dev, events: out }) });
      if (!ok2xx(r)) return false;
      for (const e of out) this.sent.add(e.id as string);
    }
    // 2. every other device's events, appended to the private hub log.
    const g = await this.request({ url: `${url}/api/study/events`, method: 'GET' });
    if (!ok2xx(g)) return false;
    await this.pullEvents(dev, g.json);
    // 3. the hub's private docs.
    const f = await this.request({ url: `${url}/api/study/files?rev=${encodeURIComponent(this.rev)}`, method: 'GET' });
    if (!ok2xx(f)) return false;
    await this.pullFiles(f.json);
    return true;
  }

  /** The hub log's parts under <root>/private/log, sorted so hub-2 follows hub. */
  private async hubLogs(dir: string): Promise<string[]> {
    const a = this.adapter();
    if (!(await a.exists(dir))) return [];
    return (await a.list(dir)).files
      .map(f => (f.includes('/') ? f : `${dir}/${f}`))
      .filter(f => /\/hub(?:-\d+)?\.jsonl$/.test(f))
      .sort();
  }

  /** Events the hub reported, minus this device's own, appended to the hub log (ids deduped). */
  private async pullEvents(dev: string, json: unknown): Promise<void> {
    const list = isRecord(json) && Array.isArray(json.events) ? json.events : [];
    const fresh: Record<string, unknown>[] = [];
    const batch = new Set<string>();
    for (const e of list) {
      // Same shape the log parser requires, so a written line always dedupes on the next read.
      if (!isRecord(e) || typeof e.id !== 'string' || !e.id || typeof e.type !== 'string'
        || typeof e.t !== 'string' || !isFinite(Date.parse(e.t)) || typeof e.v !== 'number') continue;
      if (e.dev === dev || batch.has(e.id)) continue;
      batch.add(e.id);
      fresh.push(e);
    }
    if (!fresh.length) return;
    const a = this.adapter();
    const dir = this.privLogDir();
    const known = new Set<string>();
    for (const p of await this.hubLogs(dir)) {
      try {
        for (const ev of parseLog(await a.read(p)).events) known.add(ev.id);
      } catch { /* an unreadable part does not stop the sync */ }
    }
    const add = fresh.filter(e => !known.has(e.id as string));
    if (!add.length) return;
    await this.ensureDir(dir);
    const parts = await this.hubLogs(dir);
    let n = 1;
    for (const p of parts) {
      const m = /\/hub(?:-(\d+))?\.jsonl$/.exec(p);
      if (m) n = Math.max(n, m[1] ? Number(m[1]) : 1);
    }
    let path = `${dir}/${n === 1 ? 'hub' : `hub-${n}`}.jsonl`;
    if ((await this.sizeOf(path)) >= ROTATE_BYTES) path = `${dir}/hub-${n + 1}.jsonl`;
    const text = add.map(e => JSON.stringify(e) + '\n').join('');
    if (!(await a.exists(path))) await a.write(path, text);
    else if (typeof a.append === 'function') await a.append(path, text);
    else await a.write(path, (await a.read(path)) + text); // Obsidian before 1.12.3
    this.opts.pulled?.();
  }

  /** The hub's pack docs: only `private/<name>.md`, written only when the text changed. */
  private async pullFiles(json: unknown): Promise<void> {
    const o = isRecord(json) ? json : {};
    if (o.same === true) {
      if (typeof o.rev === 'string') this.rev = o.rev;
      return;
    }
    if (Array.isArray(o.files)) {
      const a = this.adapter();
      for (const f of o.files) {
        if (!isRecord(f)) continue;
        const rel = cleanFilePath(f.path);
        if (!rel || typeof f.text !== 'string') continue;
        const p = `${this.root()}/${rel}`;
        let cur: string | null = null;
        try {
          if (await a.exists(p)) cur = await a.read(p);
        } catch { /* unreadable: write it */ }
        if (cur === f.text) continue;
        await this.ensureDir(this.privDir());
        await this.writeDoc(p, f.text);
      }
    }
    if (typeof o.rev === 'string') this.rev = o.rev;
  }

  /**
   * A pack goes in through the vault, which tells the content loader at once; the adapter alone
   * may not (always the case in the tests, possibly on a tablet). The adapter is the fallback.
   */
  private async writeDoc(path: string, text: string): Promise<void> {
    const v = this.app.vault;
    try {
      if (typeof v.getFileByPath === 'function' && typeof v.create === 'function') {
        const file = v.getFileByPath(path);
        if (file) await v.modify(file, text);
        else await v.create(path, text);
        return;
      }
    } catch { /* the vault does not know the folder yet: write it directly */ }
    await this.adapter().write(path, text);
  }

  private async ensureDir(dir: string): Promise<void> {
    const a = this.adapter();
    const parts = dir.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const p = parts.slice(0, i).join('/');
      if (p && !(await a.exists(p))) await a.mkdir(p);
    }
  }

  private async sizeOf(path: string): Promise<number> {
    const a = this.adapter();
    if (!(await a.exists(path))) return 0;
    try {
      const st = typeof a.stat === 'function' ? await a.stat(path) : null;
      if (st && typeof st.size === 'number') return st.size;
    } catch { /* fall back to reading it */ }
    return new TextEncoder().encode(await a.read(path)).length;
  }
}

/* ------------------------------- messages from the page ------------------------------- */

/**
 * One `postMessage` from the Home center's frame in Today (S43): `{homecenter:1, open:'problem'|
 * 'kata', id}` or `{homecenter:1, open:'drill'|'theorem'|'doc', doc, anchor}` (`doc` carries the
 * id in `id`), with `hidden:true` when a pick's topic must not be shown. Opens through ctx.ui,
 * which puts it in a tab and leaves Today where it was. Returns false for anything that is not a
 * Home center message; a well-formed message whose target is missing toasts instead.
 */
export async function openFromHub(index: ContentIndex, ui: StudyUi, m: unknown): Promise<boolean> {
  if (!isRecord(m)) return false;
  if (m.homecenter !== 1 || typeof m.open !== 'string') return false;
  const hidden = m.hidden === true;
  const missing = () => {
    // The id is never put in the toast: on a hidden pick it would name the topic.
    ui.toast("The Home center asked for something this vault's study folder does not have.");
    return true;
  };
  switch (m.open) {
    case 'problem': {
      if (typeof m.id !== 'string' || !m.id) return false;
      if (!index.problems.has(m.id)) return missing();
      await ui.openProblem(m.id, { hidden });
      return true;
    }
    case 'kata': {
      if (typeof m.id !== 'string' || !m.id) return false;
      if (!index.katas.has(m.id)) return missing();
      await ui.openKata(m.id, { hidden });
      return true;
    }
    case 'doc': {
      if (typeof m.id !== 'string' || !m.id) return false;
      if (!index.docs.has(m.id)) return missing();
      await ui.openDoc(m.id);
      return true;
    }
    case 'drill':
    case 'theorem': {
      if (typeof m.doc !== 'string' || !m.doc || typeof m.anchor !== 'string' || !m.anchor) return false;
      if (!index.docs.has(m.doc)) return missing();
      if (m.open === 'drill') await ui.openDrill(m.doc, m.anchor);
      else await ui.openDoc(m.doc, m.anchor);
      return true;
    }
    default:
      return false;
  }
}
