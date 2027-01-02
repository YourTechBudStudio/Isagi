// Measures the browser stream end to end: the real Chromium host, browser service and stream route, over an
// optionally throttled TCP link, into the web app's real stream client running in a real Chrome.
//
//   node --import tsx scripts/bench-browser-stream.mts --size 1920x1080 --page scroll --link 300:2
//
// Flags: --size WxH (repeatable), --page scroll|small|text|video|burst|stop|caret|still|ui
// (repeatable; `ui` measures the delay from a hover or press to its picture instead of the rate), --link Mbps:oneWayMs or `none` (repeatable),
// --seconds N, --chromium PATH (pinned shell), --client PATH (viewer Chrome), --client-software (viewer without a GPU).
//
// To stream between two machines, start a Playwright browser server on the viewing one (`chromium.launchServer`), pass
// its address as --viewer, and name this machine's reachable address as --host. Latency then also holds the difference
// between the two clocks.
// Nothing here runs in the product or in `pnpm check`.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Worker } from 'node:worker_threads';

import websocket from '@fastify/websocket';
import { Duration, Effect, Layer } from 'effect';
import Fastify from 'fastify';
import { chromium } from 'playwright-core';
import { build } from 'vite';

import { registerBrowserRoutes } from '../src/browser/api.js';
import { ChromiumHost } from '../src/browser/host/process.js';
import { BrowserDownloadsStore } from '../src/browser/session/downloads-gc.js';
import { BrowserRepository } from '../src/browser/session/repository.js';
import { BrowserService } from '../src/browser/session/service.js';
import { BrowserTargetDriver } from '../src/browser/session/target.js';
import { InternalEvents } from '../src/platform/events/index.js';
import { installAllowedOrigins, webSocketServerOptions } from '../src/platform/http/index.js';
import { DataDirectory, RuntimeDatabase } from '../src/platform/persistence/index.js';
import { makeTestDataDirectory } from '../src/platform/persistence/testing.js';
import { ProjectRepository } from '../src/projects/index.js';
import { readyToolProvisioningLayer } from '../src/tools/testing.js';

const { values: args } = parseArgs({
  options: {
    size: { type: 'string', multiple: true, default: ['1280x800', '1920x1080'] },
    page: { type: 'string', multiple: true, default: ['scroll', 'small'] },
    link: { type: 'string', multiple: true, default: ['none'] },
    seconds: { type: 'string', default: '5' },
    chromium: { type: 'string' },
    client: { type: 'string' },
    'client-software': { type: 'boolean', default: false },
    viewer: { type: 'string' },
    host: { type: 'string', default: '127.0.0.1' },
  },
});
if (!args.chromium || !(args.client || args.viewer)) {
  throw new Error('Pass --chromium, and --client or --viewer.');
}

const runtimeRoot = fileURLToPath(new URL('..', import.meta.url));
const streamClient = resolve(runtimeRoot, '../web/src/lib/browser/stream-client.ts');
const seconds = Number(args.seconds);
const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-stream-bench-'));

// The clock in the corner is 20 black or white 16px blocks holding the low bits of Date.now(), so a viewer on the
// same machine can read how old a painted frame is.
const pageHtml = `<!doctype html><meta charset=utf-8><style>body{margin:0;font:15px/1.5 sans-serif;background:#fff;color:#222}
.r{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;padding:12px}.c{border-radius:12px;box-shadow:0 2px 8px #0003;padding:12px}
.g{height:140px;border-radius:8px}#clock{position:fixed;left:0;top:0;z-index:9;display:block;width:320px;height:16px}
#dot{position:fixed;top:40px;left:20px;width:40px;height:40px;border:5px solid #ddd;border-top-color:#37f;border-radius:50%}
#v{position:fixed;inset:60px 40px}
.t{position:fixed;top:120px;width:200px;height:120px;background:#eee;z-index:9}.t:hover{background:#0c0}.t:active{background:#c00}.c:hover{background:#def}</style><canvas id=clock width=20 height=1></canvas><div id=b></div><script>
const mode=new URLSearchParams(location.hash.slice(1)).get('m');const b=document.getElementById('b');let h='';
if(mode==='text'){for(let i=0;i<900;i++)h+='<p style="margin:4px 24px">'+i+' The quick brown fox jumps over the lazy dog while packets cross the local network looking for sixty frames per second, again and again.</p>'}
else for(let i=0;i<160;i++){h+='<div class=r>';for(let j=0;j<4;j++){const a=(i*47+j*91)%360;h+='<div class=c><div class=g style="background:radial-gradient(circle at '+a%100+'% 30%,hsl('+a+' 80% 70%),hsl('+(a+80)+' 70% 40%) 60%,hsl('+(a+160)+' 60% 20%))"></div><b>Card '+i+'.'+j+'</b><p>The quick brown fox jumps over the lazy dog while '+a+' packets travel the network.</p></div>'}h+='</div>'}
b.innerHTML=h;if(mode==='small')b.insertAdjacentHTML('afterend','<div id=dot></div>');
if(mode==='ui')b.insertAdjacentHTML('afterend','<div class=t style="left:100px"></div><div class=t style="left:700px"></div>');
let vc;if(mode==='video'){const v=document.createElement('canvas');v.id='v';v.width=960;v.height=540;v.style.width='calc(100% - 80px)';v.style.height='calc(100% - 120px)';document.body.append(v);vc=v.getContext('2d')}
const cx=document.getElementById('clock').getContext('2d');window.n=0;let y=0;
function f(){n++;if(mode==='ui'||mode==='still'||mode==='caret'||(mode==='stop'&&performance.now()>3200))return;if(mode==='scroll'||mode==='text'||mode==='stop'||(mode==='burst'&&performance.now()%1100<700)){y+=7;if(y>document.body.scrollHeight-innerHeight)y=0;scrollTo(0,y)}
if(mode==='small')document.getElementById('dot').style.transform='rotate('+n*6+'deg)';
if(vc)for(let i=0;i<60;i++){vc.fillStyle='hsl('+(n*3+i*6)%360+' 70% 50%)';vc.fillRect((i*97+n*5)%960,(i*53+n*3)%540,160,90)}
if(mode==='burst'&&performance.now()%1100>=700){requestAnimationFrame(f);return}
const t=Date.now()&0xfffff;for(let i=0;i<20;i++){cx.fillStyle=t>>i&1?'#fff':'#000';cx.fillRect(i,0,1,1)}requestAnimationFrame(f)}requestAnimationFrame(f);if(mode==='caret'){setInterval(()=>{b.style.borderTop=b.style.borderTop?'':'3px solid #37f'},500)}</script>`;

// Mirrors how BrowserView paints, and counts a frame only once per display refresh.
const clientEntry = `import { createBrowserStreamClient } from ${JSON.stringify(streamClient)};
window.startBench = ({ url, width, height }) => {
  const canvas = document.querySelector('canvas');
  canvas.style.width = width + 'px'; canvas.style.height = height + 'px';
  const probe = new OffscreenCanvas(20, 1).getContext('2d', { willReadFrequently: true });
  const s = (window.stats = { painted: 0, presented: 0, bytes: 0, gaps: [], latencies: [], sizes: {} });
  let dirty = false, last = 0, seen = 0;
  const tick = (t) => { if (dirty) { dirty = false; s.presented++; if (last) s.gaps.push(t - last); last = t; } requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
  const client = createBrowserStreamClient({
    resolveUrl: async (p) => url + '?' + new URLSearchParams({ paused: String(p.paused), maxWidth: String(width * 2), maxHeight: String(height * 2) }),
    initialFrameCap: { maxWidth: width * 2, maxHeight: height * 2 },
    onFrame: (bitmap, bytes) => {
      if (!bitmap) return;
      const w = bitmap.width, h = bitmap.height;
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
      if (seen++ % 6 === 0) {
        const block = (16 * w) / width;
        for (let i = 0; i < 20; i++) probe.drawImage(bitmap, (i + 0.35) * block, block * 0.35, block * 0.3, block * 0.3, i, 0, 1, 1);
        const d = probe.getImageData(0, 0, 20, 1).data; let v = 0;
        for (let i = 0; i < 20; i++) if (d[i * 4] > 127) v |= 1 << i;
        const age = ((Date.now() & 0xfffff) - v + 0x100000) & 0xfffff;
        if (age < 5000) s.latencies.push(age);
      }
      const watch = s.watch;
      if (watch) {
        probe.drawImage(bitmap, (watch.x * w) / width, (watch.y * h) / height, 4, 4, 0, 0, 1, 1);
        const d = probe.getImageData(0, 0, 1, 1).data;
        if (watch.is(d[0], d[1], d[2])) { s.watch = null; watch.done(performance.now()); }
      }
      canvas.getContext('2d').drawImage(bitmap, 0, 0); bitmap.close();
      s.painted++; s.bytes += bytes.byteLength; s.sizes[w + 'x' + h] = (s.sizes[w + 'x' + h] ?? 0) + 1; s.last = w + 'x' + h; if (s.log) s.log.push(Math.round(performance.now()) + ':' + w); dirty = true;
    },
    onState: () => {}, onClipboard: () => {}, onError: (e) => { s.error = e; }, onTargetGone: () => { s.error = 'gone'; },
    onStatusChange: (status) => { if (status === 'reconnecting') s.reconnects = (s.reconnects ?? 0) + 1; if (status === 'connected') client.send({ type: 'resize', width, height }); },
  });
  window.benchClient = client;
};
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const refresh = () => new Promise((done) => requestAnimationFrame(done));
const mouse = (action, x, y, buttons = 0) => benchClient.send({ type: 'mouse', action, x, y, button: action === 'move' ? 'none' : 'left', buttons, clickCount: action === 'move' ? 0 : 1, modifiers: 0 });
// Milliseconds from sending an input to painting what it changed; 9999 when that never showed.
const until = (x, y, is, act) => new Promise((done) => {
  const sentAt = performance.now();
  const timer = setTimeout(() => { stats.watch = null; done(9999); }, 9999);
  stats.watch = { x, y, is, done: (at) => { clearTimeout(timer); done(Math.round(at - sentAt)); } };
  act();
});
const green = (r, g, b) => g > 150 && r < 90 && b < 90, red = (r, g, b) => r > 150 && g < 90 && b < 90;
window.benchInput = async ({ width, height, rounds }) => {
  const out = { hover: [], press: [], busyPress: [] };
  let x = 800;
  for (let i = 0; i < rounds; i++) {
    // The pointer crosses to the other button, one move per refresh as BrowserView sends them.
    const to = x === 800 ? 200 : 800, from = x;
    for (let k = 1; k < 20; k++) { const at = from + ((to - from) * k) / 20; if (Math.abs(at - to) < 110) break; mouse('move', at, 180); await refresh(); }
    x = to;
    out.hover.push(await until(x, 180, green, () => mouse('move', x, 180)));
    await wait(350 + 37 * (i % 9));
    out.press.push(await until(x, 180, red, () => mouse('down', x, 180, 1)));
    mouse('up', x, 180); await wait(400);
  }
  // Two seconds of moving over cards that all react to the pointer, then a press.
  for (let i = 0; i < Math.max(3, rounds / 4); i++) {
    for (const end = performance.now() + 2000; performance.now() < end; ) { const t = performance.now() / 300; mouse('move', width * (0.5 + 0.45 * Math.sin(t)), 300 + (height - 320) * (0.5 + 0.45 * Math.cos(t * 1.7))); await refresh(); }
    out.busyPress.push(await until(x, 180, red, () => { mouse('move', x, 180); mouse('down', x, 180, 1); }));
    mouse('up', x, 180); await wait(500);
  }
  return out;
};`;

const proxyWorker = `const net=require('node:net');const{workerData:w,parentPort}=require('node:worker_threads');
const pipe=(a,b)=>{let free=0;const queue=[];let timer=null;
const flush=()=>{timer=null;const now=performance.now();while(queue.length&&queue[0].at<=now+0.3)b.write(queue.shift().d);if(queue.length)timer=setTimeout(flush,Math.max(0,queue[0].at-now))};
a.on('data',(d)=>{const now=performance.now();free=Math.max(now,free)+d.length*8/(w.mbps*1000);queue.push({at:free+w.delay,d});
timer??=setTimeout(flush,Math.max(0,queue[0].at-now));if(free-now>20){a.pause();setTimeout(()=>a.resume(),free-now-10)}});
a.on('close',()=>b.destroy());a.on('error',()=>b.destroy())};
const s=net.createServer((c)=>{const u=net.connect({port:w.port,host:w.host,noDelay:true});c.setNoDelay(true);pipe(c,u);pipe(u,c)});
s.listen(0,w.host,()=>parentPort.postMessage(s.address().port));`;

const quantile = (values: readonly number[], q: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? Number.NaN;
};

interface Stats {
  readonly painted: number;
  readonly presented: number;
  readonly bytes: number;
  readonly gaps: readonly number[];
  readonly latencies: readonly number[];
  readonly sizes: Readonly<Record<string, number>>;
  readonly last?: string;
  readonly reconnects?: number;
  readonly error?: unknown;
}

const bundle = async () => {
  const dir = join(runtimeRoot, '.cache', 'bench-client');
  mkdirSync(dir, { recursive: true });
  const entry = join(dir, 'entry.js');
  writeFileSync(entry, clientEntry);
  const output = await build({
    configFile: false,
    logLevel: 'error',
    root: dir,
    build: { write: false, lib: { entry, formats: ['iife'], name: 'Bench', fileName: 'bench' } },
  });
  const first = (Array.isArray(output) ? output[0] : output) as unknown as {
    readonly output: ReadonlyArray<{ readonly code?: string }>;
  };
  return first.output[0]?.code ?? '';
};

/** CPU seconds used so far by the hosted Chromium, whose processes all name this run's profile or descend from it. */
const chromiumCpu = (pid: number) =>
  execFileSync('ps', ['-eo', 'pgid=,time='], { encoding: 'utf8' })
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter(([group]) => Number(group) === pid)
    // `[days-]hours:minutes:seconds` on Linux, `minutes:seconds.hundredths` on macOS.
    .map(([, time = '0']) => time.split(/[-:]/).map(Number).reverse())
    .reduce(
      (total, [secs = 0, minutes = 0, hours = 0, days = 0]) =>
        total + secs + 60 * (minutes + 60 * (hours + 24 * days)),
      0,
    );

const program = Effect.gen(function* () {
  const dataDir = makeTestDataDirectory(dataRoot);
  mkdirSync(dataDir.paths.browsersPath, { recursive: true });
  const dirLayer = Layer.succeed(DataDirectory, dataDir);
  const database = RuntimeDatabase.layer.pipe(Layer.provide(dirLayer));
  const projectsLayer = ProjectRepository.layer.pipe(Layer.provide(database));
  const host = ChromiumHost.layer.pipe(
    Layer.provide(dirLayer),
    Layer.provide(
      readyToolProvisioningLayer({
        chromium: { executablePath: args.chromium!, version: 'bench' } as never,
      }),
    ),
  );
  const downloads = BrowserDownloadsStore.layer.pipe(Layer.provide(dirLayer));
  const service = BrowserService.layerNoDeps.pipe(
    Layer.provide(BrowserRepository.layer.pipe(Layer.provide(database))),
    Layer.provide(BrowserTargetDriver.layerNoDeps.pipe(Layer.provide(host))),
    Layer.provide(downloads),
    Layer.provide(InternalEvents.layer),
  );
  const services = yield* Layer.build(
    Layer.mergeAll(database, projectsLayer, host, downloads, service),
  );
  const run = <A, E>(
    effect: Effect.Effect<A, E, BrowserService | ChromiumHost | ProjectRepository>,
  ) => Effect.runPromise(Effect.provide(effect, services));

  const fastify = Fastify({ logger: false });
  installAllowedOrigins(fastify, []);
  yield* Effect.promise(async () => {
    await fastify.register(websocket, {
      options: webSocketServerOptions,
    });
    registerBrowserRoutes(fastify, {
      runPromise: run,
      runFork: (effect: Effect.Effect<unknown, unknown, BrowserService>) =>
        void run(effect).catch((error: unknown) => console.error(error)),
    } as never);
    const script = await bundle();
    fastify.get('/bench', (_request, reply) =>
      reply
        .type('text/html')
        .send(`<!doctype html><body style="margin:0"><canvas></canvas><script>${script}</script>`),
    );
    await fastify.listen({ host: args.host, port: 0 });
  });
  const port = (fastify.server.address() as AddressInfo).port;
  const pagePath = join(dataRoot, 'page.html');
  writeFileSync(pagePath, pageHtml);

  const worktreeId = yield* Effect.promise(() =>
    run(
      Effect.gen(function* () {
        const projects = yield* ProjectRepository;
        const project = yield* projects.createProject({
          name: 'bench',
          rootPath: dataRoot,
          kind: 'folder',
        });
        yield* projects.reconcileProjectWorktrees({
          projectId: project.id,
          discovered: [{ path: dataRoot, branch: null, head: null }],
        });
        return (yield* projects.listWorktrees)[0]!.id;
      }),
    ),
  );

  yield* Effect.promise(async () => {
    const viewer = args.viewer
      ? await chromium.connect(args.viewer)
      : await chromium.launch({
          executablePath: args.client!,
          args: args['client-software']
            ? []
            : ['--use-angle=gl-egl', '--ignore-gpu-blocklist', '--enable-gpu-rasterization'],
        });
    try {
      for (const link of args.link)
        for (const size of args.size)
          for (const mode of args.page) {
            const [width, height] = size.split('x').map(Number) as [number, number];
            let linkPort = port;
            let proxy: Worker | null = null;
            if (link !== 'none') {
              const [mbps, delay] = link.split(':').map(Number);
              proxy = new Worker(proxyWorker, {
                eval: true,
                workerData: { host: args.host, port, mbps, delay },
              });
              linkPort = await new Promise<number>((done) => proxy!.once('message', done));
            }
            const target = await run(
              BrowserService.use((s) =>
                s.createEphemeral({
                  worktreeId,
                  url: `${pathToFileURL(pagePath).href}#m=${mode}`,
                  origin: 'sidebar_preview',
                } as never),
              ),
            );
            const context = await viewer.newContext({
              viewport: { width, height },
              deviceScaleFactor: 2,
            });
            const page = await context.newPage();
            await page.goto(`http://${args.host}:${linkPort}/bench`);
            await page.evaluate(
              (o) => (globalThis as unknown as { startBench(o: unknown): void }).startBench(o),
              {
                url: `ws://${args.host}:${linkPort}/api/v1/browser/targets/${target.targetId}/stream`,
                width,
                height,
              },
            );
            await page.waitForTimeout(3_000);
            if (mode === 'ui') {
              const input = (await page.evaluate(
                `benchInput(${JSON.stringify({ width, height, rounds: 16 })})`,
              )) as Readonly<Record<string, readonly number[]>>;
              console.log(
                `link=${link}`.padEnd(13),
                size.padEnd(10),
                ...Object.entries(input).map(([name, ms]) =>
                  `${name} p50=${quantile(ms, 0.5)} p95=${quantile(ms, 0.95)} ms`.padEnd(32),
                ),
              );
              await context.close();
              await run(BrowserService.use((s) => s.closeEphemeral(target.targetId)) as never);
              await proxy?.terminate();
              continue;
            }
            const pid = (await run(
              ChromiumHost.use((h) => h.currentConnection) as Effect.Effect<
                { pid: number } | null,
                never,
                ChromiumHost
              >,
            ))!.pid;
            await page.evaluate(
              'Object.assign(stats,{painted:0,presented:0,bytes:0,gaps:[],latencies:[],sizes:{}})',
            );
            const cpuBefore = chromiumCpu(pid);
            const nodeBefore = process.cpuUsage();
            const startedAt = performance.now();
            await page.waitForTimeout(seconds * 1_000);
            const stats = (await page.evaluate('stats')) as Stats;
            const elapsed = (performance.now() - startedAt) / 1_000;
            const nodeCpu = process.cpuUsage(nodeBefore);
            console.log(
              [
                `link=${link}`.padEnd(13),
                size.padEnd(10),
                mode.padEnd(7),
                `fps=${(stats.presented / elapsed).toFixed(1)}`.padEnd(9),
                `gap p95=${quantile(stats.gaps, 0.95).toFixed(0)} p99=${quantile(stats.gaps, 0.99).toFixed(0)}`.padEnd(
                  20,
                ),
                `lat p50=${quantile(stats.latencies, 0.5)} p95=${quantile(stats.latencies, 0.95)}`.padEnd(
                  20,
                ),
                `Mbps=${((stats.bytes * 8) / elapsed / 1e6).toFixed(0)}`.padEnd(9),
                `cores chromium=${((chromiumCpu(pid) - cpuBefore) / elapsed).toFixed(1)} runtime=${((nodeCpu.user + nodeCpu.system) / 1e6 / elapsed).toFixed(2)}`,
                JSON.stringify(stats.sizes),
                `last=${stats.last}`,
                stats.reconnects ? `RECONNECTS=${stats.reconnects}` : '',
                stats.error ? JSON.stringify(stats.error) : '',
              ].join(' '),
            );
            await context.close();
            await run(BrowserService.use((s) => s.closeEphemeral(target.targetId)) as never);
            await proxy?.terminate();
          }
    } finally {
      await viewer.close();
      fastify.server.closeAllConnections();
      await fastify.close();
    }
  });
}).pipe(Effect.scoped, Effect.timeout(Duration.minutes(15)));

try {
  await Effect.runPromise(program as Effect.Effect<void, unknown>);
} finally {
  rmSync(dataRoot, { recursive: true, force: true });
}
process.exit(0);
