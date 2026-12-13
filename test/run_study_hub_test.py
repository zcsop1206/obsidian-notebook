# Study mode with a Home center (S43; docs/study/SPEC.md, Home center): the built plugin on the mock
# harness against a small stand-in server on this computer. Checks the address box, what is sent and
# where it is filed, the page in Today (loaded once, kept through renders, syncs and a lost laptop),
# messages from it, and the notebook's own Today when the laptop is away at the start.
# Port: NB_HUB_TEST_PORT, else NB_TEST_PORT_BASE + 16 (8781); the stand-in takes the next one.
# NB_HUB_URL=<address> also runs the first sync and the page against a real Home center.
import json, os, sys, threading, urllib.error, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from playwright.sync_api import sync_playwright
import serve
from run_study_test import ROOT, OUT, SETUP_JS, fixture_files, wait_js

PORT = int(os.environ.get('NB_HUB_TEST_PORT', int(os.environ.get('NB_TEST_PORT_BASE', 8765)) + 16))
HUB = f'http://127.0.0.1:{PORT + 1}'
T = '2026-12-01T10:00:00.000Z'
PACK = "\n".join(['---', 'study: topic', 'id: hc-pack', 'title: A pack', 'area: gen', 'needs: []', 'build: 1', 'hidden: never', '---', '',
                  "> Written by a model for Adit. Not Adit's words.", '', '## Set', '', '> [!problem] One', '> Work it on the page.', '^hc-o1', ''])
failures = []


def check(name, ok, detail=''):
    print(('PASS ' if ok else 'FAIL ') + name + (f' ({detail})' if detail and not ok else ''))
    sys.stdout.flush()
    if not ok:
        failures.append(name)


class Hub(BaseHTTPRequestHandler):
    up, loads, posted, hosts = True, 0, [], []

    def log_message(self, *a): pass

    def reply(self, body, ctype='application/json'):
        b = body.encode() if isinstance(body, str) else json.dumps(body).encode()
        self.send_response(200 if Hub.up else 503)
        self.send_header('Content-Type', ctype); self.send_header('Content-Length', str(len(b))); self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        if self.path.startswith('/?'):
            Hub.loads += 1
            return self.reply('<!doctype html><title>hub</title><input id="typed"><p>Home center page</p>', 'text/html')
        if self.path.startswith('/api/study/files'):
            return self.reply({'rev': 'r1', 'same': True} if 'rev=r1' in self.path else
                              {'rev': 'r1', 'files': [{'path': 'private/hc-pack.md', 'text': PACK, 'private': True}]})
        self.reply({'skipped': 0, 'events': [{'v': 1, 'id': 'home-x-0', 't': T, 'dev': 'home', 'type': 'drill', 'doc': 'fx-units',
                                             'item': 'd-units', 'grade': 'clean', 'ms': 1000, 'src': 'drill'}]})

    def do_POST(self):
        b = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        if Hub.up: Hub.posted += b['events']
        self.reply({'added': len(b['events']), 'skipped': 0})


def request(r):
    """Obsidian's requestUrl: outside the page's origin rules, no Origin header."""
    Hub.hosts.append(r['url'])
    q = urllib.request.Request(r['url'], (r.get('body') or '').encode() or None, {'Content-Type': 'application/json'}, method=r['method'])
    try:
        with urllib.request.urlopen(q, timeout=20) as x:
            return {'status': x.status, 'text': x.read().decode()}
    except urllib.error.HTTPError as e:
        return {'status': e.code, 'text': e.read().decode()}


BOOT = """async hub => {
  window.obsidian.requestUrl = async r => { const x = await window.hubRequest({ url: r.url, method: r.method, body: r.body || '' });
    return { status: x.status, text: x.text, get json() { return JSON.parse(x.text); } }; };
  window.pluginData = { study: { root: 'study', device: 'test-pad', minutes: 45, hub } };
  window.plugin = await loadPlugin();
  window.T = () => app.workspace.getLeavesOfType('notebook-study-today')[0]?.view.contentEl;
  window.F = () => T()?.querySelector('iframe');
  window.seen = e => !!e && getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().height > 0;
  window.hubShown = () => seen(F()?.parentElement) && !T().querySelector('.nb-sp-today');
  window.logs = () => Object.fromEntries([...fs.entries()].filter(([p]) => /\\/(log|ink)\\//.test(p)));
}"""


def boot(browser, hub):
    page = browser.new_page(viewport={'width': 1024, 'height': 768})
    page.errors = []
    page.on('pageerror', lambda e: page.errors.append(str(e)))
    page.expose_function('hubRequest', request)
    page.goto(f'http://localhost:{PORT}/test/harness.html')
    page.evaluate(SETUP_JS, fixture_files())
    page.evaluate(BOOT, hub)
    return page


def main():
    srv = serve.start(PORT, ROOT)
    hub = ThreadingHTTPServer(('127.0.0.1', PORT + 1), Hub)
    threading.Thread(target=hub.serve_forever, daemon=True).start()
    try:
        with sync_playwright() as p:
            b = p.chromium.launch()
            page = boot(b, '')
            # the address box: nothing is sent until he leaves it
            page.evaluate("""() => { const t = plugin.settingTabs[0]; t.display(); document.body.appendChild(t.containerEl);
              window.box = t.containerEl.querySelector('.nb-study-setting-hub input'); }""")
            page.evaluate("async u => { for (let i = 8; i <= u.length; i++) { box.value = u.slice(0, i); box.dispatchEvent(new Event('input')); await sleep(5); } }", HUB)
            check('address: typing it contacts nothing', not Hub.hosts and page.evaluate("() => plugin.settings.study.hub") == '', Hub.hosts[:3])
            page.evaluate("async () => { box.dispatchEvent(new Event('change')); await sleep(700); plugin.settingTabs[0].containerEl.remove(); }")
            check('address: saved and used once he leaves the box', page.evaluate("() => pluginData.study.hub") == HUB and all(h.startswith(HUB + '/') for h in Hub.hosts) and Hub.hosts)
            # what arrives
            check('sync: the pack arrives as a private doc', wait_js(page, "() => fs.has('study/private/hc-pack.md') && plugin.study.content().docs.has('hc-pack')"))
            check('sync: work done in the Home center counts here', wait_js(page, "() => plugin.study.events().some(e => e.id === 'home-x-0')"))
            # what leaves, and where it is filed
            page.evaluate("""async () => { const s = { verdict: 'held', help: 0, gaveUp: false, ms: 1, called: [], used: [], hidden: false, hook: false };
              await plugin.study.log({ type: 'settle', item: 'hc-o1', ...s }); await plugin.study.log({ type: 'open', doc: 'fx-units' }); }""")
            lg = page.evaluate("() => logs()")
            pub = ''.join(v for k, v in lg.items() if k.startswith('study/log/')); prv = ''.join(v for k, v in lg.items() if k.startswith('study/private/log/'))
            check('log: a pack problem is filed only in private/', 'hc-o1' in prv and 'hc-o1' not in pub, json.dumps(list(lg)))
            check('log: an ordinary doc is filed where it always was', 'fx-units"' in pub and 'test-pad' in pub)
            page.wait_for_timeout(2900)
            check('sync: both reach the Home center two seconds later, once each', sorted(e['type'] for e in Hub.posted if e['dev'] == 'test-pad') == ['open', 'settle'], len(Hub.posted))
            # Today
            page.evaluate("async () => { await plugin.study.ui.openToday(); }")
            check('today: shows the Home center', wait_js(page, "() => hubShown()") and page.frame_locator('iframe').locator('p').inner_text() == 'Home center page')
            page.frame_locator('iframe').locator('#typed').fill('half a line')
            page.evaluate("async () => { for (let i = 0; i < 3; i++) { await plugin.study.log({ type: 'open', doc: 'fx-div' }); await plugin.study.hub.sync(); } await sleep(300); }")
            kept = lambda: page.frame_locator('iframe').locator('#typed').input_value()
            check('today: the page is not reloaded by renders, events or syncs', Hub.loads == 1 and kept() == 'half a line', Hub.loads)
            page.screenshot(path=os.path.join(OUT, 'study-hub-today.png'))
            Hub.up = False
            page.evaluate("async () => { await plugin.study.hub.sync(); await sleep(200); }")
            check('today: a lost laptop does not take the page away mid-round', page.evaluate("() => hubShown() && /not reachable/.test(T().innerText)") and kept() == 'half a line')
            page.evaluate("async () => { T().querySelector('.nb-sp-hubbtn').click(); await sleep(200); }")
            check("today: one tap gives the notebook's own plan", page.evaluate("() => !hubShown() && !!T().querySelector('.nb-sp-today') && /own plan/.test(T().innerText)"))
            Hub.up = True
            page.evaluate("async () => { await plugin.study.hub.sync(); await sleep(200); T().querySelector('.nb-sp-hubbtn').click(); await sleep(300); }")
            check('today: and one tap back, where he left it', page.evaluate("() => hubShown()") and Hub.loads == 1 and kept() == 'half a line', Hub.loads)
            # messages
            page.evaluate("() => { window.opened = []; for (const k of ['openProblem', 'openDrill', 'openDoc']) plugin.study.ui[k] = async (...a) => { opened.push([k, ...a]); }; }")
            fr = next(f for f in page.frames if f.url.startswith(HUB))
            fr.evaluate("() => { parent.postMessage({ homecenter: 1, open: 'problem', id: 'hc-o1' }, '*'); parent.postMessage({ homecenter: 1, open: 'drill', doc: 'fx-units', anchor: 'x' }, '*'); }")
            page.evaluate("async () => { window.postMessage({ homecenter: 1, open: 'doc', id: 'fx-div' }, '*'); await sleep(300); }")
            op = page.evaluate("() => opened")
            check('messages: the page opens things here, anything else does not', [o[0] for o in op] == ['openProblem', 'openDrill'], json.dumps(op))
            check('no page errors', not page.errors, ' | '.join(page.errors[:3]))
            page.close()
            # away from the start
            Hub.up = False
            page = boot(b, HUB); n = Hub.loads
            page.evaluate("async () => { await plugin.study.ui.openToday(); await sleep(400); }")
            check("away: Today is the notebook's own plan and says so", page.evaluate("() => !!T().querySelector('.nb-sp-today') && /Laptop not reachable/.test(T().innerText)") and Hub.loads == n)
            Hub.up = True
            page.evaluate("async () => { await plugin.study.hub.sync(); }")
            check('away: the page comes by itself once the laptop is back', wait_js(page, "() => hubShown()") and Hub.loads == n + 1, Hub.loads - n)
            page.close()
            real = os.environ.get('NB_HUB_URL')
            if real:
                page = boot(b, real)
                page.evaluate("async () => { window.r = await plugin.study.hub.sync(); await plugin.study.ui.openToday(); }")
                check('real hub: sync succeeds', page.evaluate("() => r"))
                print('docs', page.evaluate("() => [...plugin.study.content().docs.keys()].filter(k => /pack/.test(k))"), 'events', page.evaluate("() => plugin.study.events().length"))
                fl = page.frame_locator('iframe')
                fl.locator('.next').wait_for(timeout=15000)
                print('today:', fl.locator('.next').inner_text().replace('\n', ' | ')[:200])
                page.wait_for_timeout(4000)
                page.evaluate("() => { window.opened = []; plugin.study.ui.openProblem = async (...a) => { opened.push(a); }; }")
                fl.locator('[data-study=start]').click(); fl.locator('.nbopen').first.click(); page.wait_for_timeout(400)
                op = page.evaluate("() => opened")
                check('real hub: a round starts in Today and "Open here" opens its problem', len(op) == 1 and op[0][0] in page.evaluate("() => [...plugin.study.content().problems.keys()]"), json.dumps(op))
                page.screenshot(path=os.path.join(OUT, 'study-hub-real.png'))
                check('real hub: no page errors', not page.errors, ' | '.join(page.errors[:3]))
            b.close()
    finally:
        srv.terminate(); hub.shutdown()
    print(f'\n{len(failures)} failure(s)' if failures else '\nall Home center checks passed')
    sys.exit(1 if failures else 0)


if __name__ == '__main__':
    main()
