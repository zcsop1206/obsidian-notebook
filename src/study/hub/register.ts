/**
 * Wires the Home center link (S43; docs/study/SPEC.md, Home center): a HubSync over Obsidian's
 * requestUrl (throw: false, a JSON content type, an 8 s limit), scheduled to sync at start, every
 * minute while the app is visible, when the app becomes visible, and 2 s after an event is
 * logged. HubSync itself guarantees two never run at once. `settled` (index.ts's emit('hub'))
 * tells the panels a sync changed the link's state.
 *
 * Kept out of sync.ts so the unit tests can import the sync without the `obsidian` runtime.
 */
import { requestUrl } from 'obsidian';
import type { StudyContext } from '../context';
import type { EventStore } from '../store/events';
import { HubSync, type HubReply, type HubRequest } from './sync';

const MINUTE_MS = 60_000;
const AFTER_LOG_MS = 2_000;
const REQUEST_MS = 8_000;

export function register(ctx: StudyContext, store: EventStore, settled: (ok: boolean) => void): HubSync {
  const request = async (r: HubRequest): Promise<HubReply> => {
    const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Home center request timed out')), REQUEST_MS));
    const res = await Promise.race([
      requestUrl({ url: r.url, method: r.method, body: r.body, contentType: 'application/json', throw: false }),
      timeout,
    ]);
    return { status: res.status, json: res.json };
  };
  const hub = new HubSync(ctx.app, {
    root: () => ctx.settings().root,
    url: () => ctx.settings().hub,
    device: () => ctx.settings().device,
    own: () => ctx.events(),
    pulled: () => void store.reload(),
    settled,
  }, request);
  ctx.hub = hub;

  let timer: ReturnType<typeof setTimeout> | null = null;
  const kick = () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void hub.sync();
    }, AFTER_LOG_MS);
  };
  const off = ctx.onChange(what => {
    if (what === 'events') kick();
  });
  const onVis = () => {
    if (document.visibilityState === 'visible') void hub.sync();
  };
  document.addEventListener('visibilitychange', onVis);
  const every = setInterval(() => {
    if (document.visibilityState === 'visible') void hub.sync();
  }, MINUTE_MS);
  ctx.plugin.register(() => {
    off();
    if (timer !== null) clearTimeout(timer);
    clearInterval(every);
    document.removeEventListener('visibilitychange', onVis);
  });
  void hub.sync();
  return hub;
}
