// Study mode with the Home center (docs/study/SPEC.md, Home center): private docs never reach the
// synced log or ink folders, and the hub's events and pack docs arrive in <root>/private/.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { App } from 'obsidian';
import { EventStore } from '../../src/study/store/events';
import { buildIndex } from '../../src/study/format/index-build';
import { inkPath } from '../../src/study/ink/model';
import { parseStudySettings } from '../../src/study/view/settings';
import { HubSync, cleanHub, isPrivateEvent, openFromHub, type HubRequest } from '../../src/study/hub/sync';

type Handler = (...args: unknown[]) => void;

function fakeApp(opts: { append?: boolean; stat?: boolean } = {}) {
  const fs = new Map<string, string>();
  const dirs = new Set<string>();
  const sizes = new Map<string, number>();
  const calls: string[] = [];
  const handlers: Record<string, Handler[]> = {};
  const adapter: Record<string, unknown> = {
    async exists(p: string) { return fs.has(p) || dirs.has(p); },
    async mkdir(p: string) { calls.push(`mkdir ${p}`); dirs.add(p); },
    async write(p: string, d: string) { calls.push(`write ${p}`); fs.set(p, String(d)); },
    async read(p: string) { calls.push(`read ${p}`); if (!fs.has(p)) throw new Error(`ENOENT ${p}`); return fs.get(p)!; },
    async list(p: string) {
      calls.push(`list ${p}`);
      const kids = (q: string) => q.startsWith(p + '/') && !q.slice(p.length + 1).includes('/');
      return { files: [...fs.keys()].filter(kids), folders: [...dirs].filter(kids) };
    },
  };
  if (opts.append !== false) {
    adapter.append = async (p: string, d: string) => {
      calls.push(`append ${p}`);
      if (!fs.has(p)) throw new Error(`append to missing ${p}`);
      fs.set(p, fs.get(p)! + d);
    };
  }
  if (opts.stat) {
    adapter.stat = async (p: string) => (fs.has(p) ? { type: 'file', size: sizes.get(p) ?? new TextEncoder().encode(fs.get(p)!).length, ctime: 0, mtime: 0 } : null);
  }
  const vault = {
    adapter,
    on(name: string, cb: Handler) { (handlers[name] = handlers[name] || []).push(cb); return { name, cb }; },
    offref(ref: { name: string; cb: Handler }) { const L = handlers[ref.name] || []; const i = L.indexOf(ref.cb); if (i >= 0) L.splice(i, 1); },
    trigger(name: string, ...args: unknown[]) { for (const cb of [...(handlers[name] || [])]) cb(...args); },
    handlerCount() { return Object.values(handlers).reduce((n, L) => n + L.length, 0); },
  };
  return { app: { vault } as unknown as App, fs, dirs, sizes, calls, vault };
}

function line(e: Record<string, unknown>): string {
  return JSON.stringify({ v: 1, dev: 'x', ...e });
}

const PACK = '---\nstudy: topic\nid: tst1-pack\ntitle: Pack\narea: gen\nneeds: []\nbuild: 1\nhidden: never\n---\n\n> Written by a model for Adit. Not Adit\'s words.\n\n> [!problem] One\n> Work it on the printed page.\n^tst1-o1\n';
const HEAT = PACK.replace(/tst1-pack/, 'heat').replace('tst1-o1', 'inv-th-bead');
const index = () => buildIndex([{ path: 'study/private/tst1-pack.md', text: PACK }, { path: 'study/topics/heat.md', text: HEAT }]);
const settle = (item: string) => ({ type: 'settle', item, verdict: 'held', help: 0, gaveUp: false, ms: 1, called: [], used: [], hidden: false, hook: false }) as const;

test('events about a private doc go to the private log, everything else to the synced one', async () => {
  const f = fakeApp();
  const ix = index();
  const store = new EventStore(f.app, () => 'study', () => 'ipad', () => {}, e => isPrivateEvent(ix, 'study', e));
  await store.reload();
  await store.append(settle('tst1-o1'));
  await store.append(settle('inv-th-bead'));
  await store.append({ type: 'open', doc: 'tst1-pack' });
  await store.append(settle('gone-from-the-index'));                       // unknown: treated as private
  const pub = f.fs.get('study/log/ipad.jsonl')!, priv = f.fs.get('study/private/log/ipad.jsonl')!;
  assert.equal(pub.trim().split('\n').length, 1); assert.ok(pub.includes('inv-th-bead'));
  assert.equal(priv.trim().split('\n').length, 3); assert.ok(!pub.includes('tst1'));
  const again = new EventStore(f.app, () => 'study', () => 'ipad', () => {});
  assert.equal((await again.reload()).length, 4);                          // both logs are read back
});

test('ink on a private doc stays in the private folder', () => {
  assert.equal(inkPath('study', 'heat', 'ipad', 'study/topics/heat.md'), 'study/ink/heat.ipad.json');
  assert.equal(inkPath('study', 'tst1-pack', 'ipad', 'study/private/tst1-pack.md'), 'study/private/ink/tst1-pack.ipad.json');
});

const ev = (id: string, dev: string) => ({ v: 1, id, dev, t: '2026-12-12T10:00:00.000-05:00', ...settle('tst1-o1') });
function hub(over: Partial<Record<string, unknown>> = {}, seen: HubRequest[] = []) {
  return async (r: HubRequest) => {
    seen.push(r);
    const path = r.url.replace('https://x.ts.net', '');
    if (r.method === 'POST') return { status: 200, json: { added: 1, skipped: 0 } };
    if (path.startsWith('/api/study/events')) return { status: 200, json: over.events ?? { events: [ev('home-r1-0', 'home'), ev('ipad-1', 'ipad'), ev('desk-1', 'desktop')], skipped: 0 } };
    if (path.startsWith('/api/study/files')) return { status: 200, json: over.files ?? { rev: 'r1', files: [{ path: 'private/tst1-pack.md', text: PACK, private: true }, { path: 'topics/heat.md', text: HEAT, private: false }] } };
    return { status: 404, json: null };
  };
}

test('a sync sends this device\'s events and brings back the others and the packs, all under private/', async () => {
  const f = fakeApp(); const seen: HubRequest[] = [];
  const s = new HubSync(f.app, { root: () => 'study', url: () => 'https://x.ts.net', device: () => 'ipad', own: () => [ev('ipad-1', 'ipad'), ev('home-r1-0', 'home')] as never }, hub({}, seen));
  assert.equal(await s.sync(), true); assert.equal(s.online, true);
  const post = seen.find(r => r.method === 'POST')!;
  assert.deepEqual(JSON.parse(post.body!).events.map((e: { id: string }) => e.id), ['ipad-1']); assert.equal(JSON.parse(post.body!).dev, 'ipad');
  const log = f.fs.get('study/private/log/hub.jsonl')!;
  assert.deepEqual(log.trim().split('\n').map(l => JSON.parse(l).id), ['home-r1-0', 'desk-1']);
  assert.equal(f.fs.get('study/private/tst1-pack.md'), PACK);
  assert.ok(!f.fs.has('study/topics/heat.md'));                            // the vault's own sync brings the public docs
  assert.ok([...f.fs.keys()].every(k => k.startsWith('study/private/')));
  f.calls.length = 0; seen.length = 0;
  await s.sync();
  assert.ok(!f.calls.some(c => c.startsWith('write')));                    // nothing new: nothing written, so nothing reloads
  assert.ok(!seen.some(r => r.method === 'POST')); assert.ok(seen.some(r => r.url.includes('rev=r1')));
});

test('a file name from the hub can only land in private/', async () => {
  const f = fakeApp();
  const bad = ['private/../../x.md', '/etc/x.md', 'private/a/b.md', 'private/x.js', 'topics/y.md', 'private\\..\\x.md'].map(path => ({ path, text: 'x', private: true }));
  const s = new HubSync(f.app, { root: () => 'study', url: () => 'https://x.ts.net', device: () => 'ipad', own: () => [] }, hub({ files: { rev: 'q', files: bad } }));
  await s.sync();
  assert.deepEqual([...f.fs.keys()].filter(k => !k.endsWith('hub.jsonl')), []);
});

test('no hub, or a hub that is away: nothing changes and the notebook carries on', async () => {
  const f = fakeApp();
  const off = new HubSync(f.app, { root: () => 'study', url: () => '', device: () => 'ipad', own: () => [] }, async () => { throw new Error('should not be called'); });
  assert.equal(await off.sync(), false);
  const away = new HubSync(f.app, { root: () => 'study', url: () => 'https://x.ts.net', device: () => 'ipad', own: () => [ev('ipad-1', 'ipad')] as never }, async () => { throw new Error('net'); });
  assert.equal(await away.sync(), false); assert.equal(away.online, false); assert.equal(f.fs.size, 0);
});

test('the address must be https, or this computer', () => {
  assert.equal(cleanHub(' https://x.ts.net/ '), 'https://x.ts.net'); assert.equal(cleanHub('x.ts.net'), 'https://x.ts.net');
  assert.equal(cleanHub('http://127.0.0.1:8765'), 'http://127.0.0.1:8765');
  for (const b of ['http://x.ts.net', 'javascript:alert(1)', 'https://u:p@x.ts.net', '']) assert.equal(cleanHub(b), '');
  assert.equal(parseStudySettings({ hub: 'http://evil.example' }).hub, ''); assert.equal(parseStudySettings({}).hub, '');
});

test('a message from the page opens the exact thing, and nothing else gets through', async () => {
  const log: unknown[] = [];
  const ui = { openProblem: async (...a: unknown[]) => { log.push(['problem', ...a]); }, openDrill: async (...a: unknown[]) => { log.push(['drill', ...a]); }, openKata: async (...a: unknown[]) => { log.push(['kata', ...a]); }, openDoc: async (...a: unknown[]) => { log.push(['doc', ...a]); }, toast: (m: string) => { log.push(['toast', m]); } };
  const ix = index(); const go = (m: unknown) => openFromHub(ix, ui as never, m);
  assert.equal(await go({ homecenter: 1, open: 'problem', id: 'tst1-o1' }), true);
  assert.deepEqual(log.pop(), ['problem', 'tst1-o1', { hidden: false }]);
  await go({ homecenter: 1, open: 'doc', id: 'heat' }); assert.deepEqual(log.pop(), ['doc', 'heat']);
  await go({ homecenter: 1, open: 'problem', id: 'not-here' }); assert.equal((log.pop() as unknown[])[0], 'toast');
  for (const m of [null, 'x', { open: 'problem', id: 'tst1-o1' }, { homecenter: 1, open: 'eval', id: 'x' }, { homecenter: 1, open: 'problem', id: 5 }]) assert.equal(await go(m), false);
  assert.deepEqual(log, []);
});
