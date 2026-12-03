// Loaded with `bun --preload` before the unmodified cmux server. The server has
// no flag to stop it from launching agents (claude, codex app-server, opencode
// acp, ...) at start, or on demand with auto-approve. Here they look like
// commands that are not installed. It also adds the follow page and makes the
// server read-only: nothing can send text or an interrupt to a terminal.
import { basename } from "node:path";
import { readFileSync } from "node:fs";
import { UUID, signLink } from "./common";
import { PAGE, PLAIN_CLICK, followSurface, closeChat, projectFiles, pickChat, renameChat, moveChat } from "./follow";
import { liveJoin, liveServer } from "./live";
import "./queue";

const shim = process.env.CMUX_BUNDLED_CLI_PATH ?? "";
const PLAIN = new Set(["git", "defaults"]);
// ps, pgrep, and lsof are for lib/follow.ts.
const EXACT = new Set(["/Applications/Ghostty.app/Contents/MacOS/ghostty", "/bin/ps", "/usr/bin/pgrep", "/usr/sbin/lsof"]);

function check(args: any[]) {
  const cmd = Array.isArray(args[0]) ? args[0][0] : args[0]?.cmd?.[0];
  if (EXACT.has(cmd) || PLAIN.has(cmd)) return;
  // The chat asks for cmux messages every 30 seconds: not in the log.
  if (cmd !== shim) console.log(`[orca-chat guard] blocked process: ${basename(String(cmd))}`);
  throw new Error(`Executable not found in $PATH: "${basename(String(cmd))}" (blocked by orca-chat)`);
}

const spawn = Bun.spawn as any;
const spawnSync = Bun.spawnSync as any;
(Bun as any).spawn = (...args: any[]) => (check(args), spawn(...args));
(Bun as any).spawnSync = (...args: any[]) => (check(args), spawnSync(...args));

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
  if (url.hostname === "127.0.0.1") return realFetch(input, init);
  console.log(`[orca-chat guard] blocked request: ${url.hostname}`);
  throw new Error("network is off in orca-chat");
}) as typeof fetch;

const TOKEN = process.env.CMUX_AGENT_CHAT_TOKEN ?? "";
const READ_OPS = new Set(["subscribe", "get-file-diff"]);

// The same rules as hasTrustedHost and hasTrustedOrigin in server.ts.
function trusted(req: Request): boolean {
  const host = req.headers.get("host") ?? "", origin = req.headers.get("origin");
  try {
    if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(`http://${host}`).hostname)) return false;
    return origin === null || (new URL(origin).protocol === "http:" && new URL(origin).host === host);
  } catch {
    return false;
  }
}

async function follow(url: URL): Promise<Response> {
  const surface = url.searchParams.get("cmux")?.toLowerCase();
  if (!surface || !UUID.test(surface) || url.searchParams.has("worktree")) return new Response("a cmux surface id is required", { status: 400 });
  if (url.pathname === `/${TOKEN}/follow`) return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
  const state = await followSurface(surface).catch((err) => ({ session: null, title: "", message: `The session is not known: ${err?.message ?? err}` }));
  return Response.json(state, { headers: { "cache-control": "no-store" } });
}

// A pick does something, so only the script of our own page can send it: an image or a link
// in a chat has no such header, and another site may not set it.
function stripAction(req: Request, url: URL, action: "pick" | "rename" | "close" | "move" | "paths" | "open"): Response {
  const [from, to] = ["cmux", "to"].map((k) => (url.searchParams.get(k) ?? "").toLowerCase());
  if (req.headers.get("x-orca-chat") !== action || !["same-origin", null].includes(req.headers.get("sec-fetch-site"))) return new Response("forbidden", { status: 403 });
  if (action === "paths" || action === "open") {
    try {
      const open = action === "open";
      const paths = open ? [url.searchParams.get("path")] : JSON.parse(url.searchParams.get("paths") ?? "null");
      const found = projectFiles(from, url.searchParams.get("session"), paths, open);
      if (found && (!open || found.length)) {
        const headers = { "cache-control": "no-store" };
        return open ? new Response(null, { status: 204, headers }) : Response.json(found, { headers });
      }
    } catch {}
    return new Response(null, { status: 404 });
  }
  const workspace = (url.searchParams.get("workspace") ?? "").toLowerCase();
  const ok = action === "pick" ? pickChat(from, to) : action === "close" ? closeChat(from, to) : action === "move"
    ? moveChat(from, workspace, (url.searchParams.get("target") ?? "").toLowerCase(), url.searchParams.get("place"))
    : renameChat(from, workspace, url.searchParams.get("title"));
  return new Response(null, { status: ok ? 204 : 404, headers: { "cache-control": "no-store" } });
}

// The one-time link that cmux-chat-open gives to cmux: valid for a minute.
const used = new Set<string>();
function openLink(url: URL): Response {
  const [surface, until, sig] = ["cmux", "until", "sig"].map((k) => url.searchParams.get(k) ?? "");
  if (!UUID.test(surface) || !(Number(until) > Date.now()) || sig !== signLink(TOKEN, surface, until) || used.has(sig)) return new Response("The link is not valid. Run cmux-chat-open again.", { status: 404 });
  used.add(sig);
  return new Response(null, { status: 302, headers: { location: `/${TOKEN}/follow?cmux=${surface}`, "cache-control": "no-store" } });
}

// The full width, not the 760 px of cmux: these are all its parts with that cap.
// The app sets its font sizes on the root by script, so they need !important.
const WIDE = ".connection-notice,.msg,.agent-messages-queued,details.thinking,.activity-indicator,.tool,.turn-activity,.turn-live-activity,.turn-actions,.error-block-wrap,.status-line,.plan-block,.files-changed";

// The look of Claude Code in a terminal, dark theme: the colors are those of 2.1.332,
// code blocks are its "Monokai Extended".
const TERMINAL = [
  ".msg .body :not(pre)>code{color:#b1b9f9;background:none;padding:0}",
  ".msg .body :is(h1,h2,h3,h4,h5,h6){font-weight:700}.msg .body h1{font-style:italic;text-decoration:underline}",
  ".msg .body blockquote{font-style:italic}.msg .body a{text-decoration:underline}",
  ".msg .body .markdown-table-wrap th{font-weight:700;color:var(--text)}",
  ".tool .name{font-weight:700;color:var(--text)}.tool-dot.ok{background:#4eba65}.tool-dot.fail{background:#ff6b80}",
  ".markdown-code{--shiki-token-keyword:#f92672;--shiki-token-function:#a6e22e;--shiki-token-string:#e6db74;--shiki-token-string-expression:#e6db74;--shiki-token-constant:#be84ff;--shiki-token-parameter:#fd971f;--shiki-token-comment:#75715e;--shiki-token-punctuation:#f8f8f2}",
].join("");

const BLOCK_STYLE = `
.markdown-code{position:relative;margin:4px 0 12px;border:1px solid var(--border);border-radius:6px;padding:8px 12px}
p:has(+ .markdown-code){margin-bottom:4px}
.markdown-code .code-header{display:contents}
.markdown-code .code-lang{display:none}
.markdown-code .code-copy{position:absolute;top:2px;right:2px;z-index:1;opacity:0}
.markdown-code:hover .code-copy,.markdown-code .code-copy:focus-visible{opacity:1}
:is(.msg .body .markdown-code,.markdown-code) pre{margin:0;padding:0;white-space:pre-wrap;overflow-wrap:anywhere;overflow-x:visible}
:is(.msg .body .markdown-code,.markdown-code) pre code{display:block;white-space:inherit;overflow-wrap:inherit}
.markdown-code[data-kind="quote"]{background:none;border:0;border-left:3px solid #6272a4;border-radius:0;padding:2px 0 2px 12px}
:is(.msg .body .markdown-code,.markdown-code)[data-kind="quote"] :is(pre,pre code,pre span){font:inherit;color:inherit!important;background:none!important}
`;

const FOCUS = `<script id="cmux-chat-focus">if (parent !== window) (${PLAIN_CLICK})(() => {
  parent.postMessage({type:"orca-chat-focus"}, location.origin);
});</script>`;

const PATHS = String.raw`<style>.orca-path{cursor:pointer}.orca-path:hover{text-decoration:underline}</style><script id="cmux-chat-paths">(() => {
  if (window === parent) return;
  const selector = '.msg .body :not(pre) > code', checked = new WeakMap(), checkedBlocks = new WeakMap(), pending = new Map();
  let next = 0;
  const pathOf = text => text.replace(/:\d+(?::\d+)?$/, '');
  const looksLikePath = path => path.length <= 300 && !/\s|:\/\//.test(path) &&
    (path.startsWith('/') || path.startsWith('~/') || path.includes('/') || /\.[A-Za-z0-9][\w.-]*$/.test(path));
  const decorate = (node, path, file) => {
    node.classList.add('orca-path');
    node.dataset.orcaFile = file;
    node.title = 'Open ' + path;
    node.setAttribute('role', 'link');
    node.tabIndex = 0;
  };
  function tokens(block) {
    const out = [];
    for (const el of [block, ...block.querySelectorAll('*')]) for (const node of el.childNodes) {
      if (node.nodeType !== 3 || node.parentElement.closest('a,pre,input,textarea,select,button,code,.tool,.orca-path')) continue;
      for (const match of node.data.matchAll(/\S+/g)) {
        const lead = /^["'([{\u2018\u201c]*/.exec(match[0])[0].length;
        const tail = /[.,:;)\]}'"\u2019\u201d]*$/.exec(match[0])[0].length;
        const text = match[0].slice(lead, match[0].length - tail);
        const path = pathOf(text);
        if (text && looksLikePath(path)) out.push({ node, start: match.index + lead, end: match.index + match[0].length - tail, text, path, order:out.length });
      }
    }
    return out;
  }
  function send(groups) {
    let batch = [];
    const flush = () => {
      if (batch.length) parent.postMessage({type:'orca-chat-paths', paths:batch}, location.origin);
      batch = [];
    };
    for (const group of groups) {
      if (batch.length + group.length > 50) flush();
      batch.push(...group.slice(0, 50));
      if (batch.length === 50) flush();
    }
    flush();
  }
  function scan(nodes) {
    const groups = [], blocks = new Set();
    function check(code) {
      if (!code.matches(selector) || code.closest('pre,.tool,a')) return;
      const text = code.textContent;
      if (checked.get(code) === text) return;
      checked.set(code, text);
      if (code.classList.contains('orca-path')) {
        code.classList.remove('orca-path');
        delete code.dataset.orcaFile;
        for (const attr of ['title','role','tabindex']) code.removeAttribute(attr);
      }
      const path = pathOf(text);
      if (looksLikePath(path)) {
        const id = 'p' + ++next;
        pending.set(id, { kind:'code', node:code, text, path });
        groups.push([path]);
      }
    }
    for (const node of nodes) {
      const code = (node.nodeType === 1 ? node : node.parentElement)?.closest('code');
      if (code) check(code);
      node.querySelectorAll?.(selector).forEach(check);
      const root = node.nodeType === 1 || node.nodeType === 9 ? node : node.parentElement;
      if (root?.closest?.('.msg .body')) blocks.add(root.closest('p,li,h1,h2,h3,h4,h5,h6,.body'));
      root?.querySelectorAll?.('.msg .body p,.msg .body li,.msg .body h1,.msg .body h2,.msg .body h3,.msg .body h4,.msg .body h5,.msg .body h6').forEach(block => blocks.add(block));
      root?.querySelectorAll?.('.msg .body').forEach(body => { if (![...body.children].some(child => /^(P|LI|H[1-6])$/.test(child.tagName))) blocks.add(body); });
    }
    for (const block of blocks) {
      const signature = block.textContent;
      if (checkedBlocks.get(block) === signature) continue;
      checkedBlocks.set(block, signature);
      const found = tokens(block), bases = found.filter(token => token.path.startsWith('/') || token.path.startsWith('~/'));
      for (const token of found) {
        const id = 'p' + ++next;
        pending.set(id, { kind:'text', ...token, value:token.node.data });
        const earlier = bases.filter(base => base.order < token.order && !token.path.startsWith('/') && !token.path.startsWith('~/')).slice(0, 49);
        groups.push(earlier.length ? earlier.map(base => ({id, path:token.path, base:base.path})) : [{id, path:token.path}]);
      }
    }
    send(groups);
  }
  new MutationObserver(records => {
    const nodes = new Set();
    for (const r of records) {
      if (r.target.parentElement?.closest('code') || r.target.nodeName === 'CODE') nodes.add(r.target);
      for (const n of r.addedNodes) nodes.add(n);
    }
    scan(nodes);
  }).observe(document, {subtree:true, childList:true, characterData:true});
  scan([document]);
  window.addEventListener('message', e => {
    if (e.origin !== location.origin || e.source !== parent || e.data?.type !== 'orca-chat-paths-ok' || !Array.isArray(e.data.paths)) return;
    const files = new Map();
    for (const answer of e.data.paths) {
      if (typeof answer === 'string') for (const [id, item] of pending) if (item.kind === 'code' && item.path === answer) {
        if (checked.get(item.node) === item.node.textContent && item.text === item.node.textContent) decorate(item.node, item.path, answer);
        pending.delete(id);
      }
      if (answer && typeof answer.id === 'string' && typeof answer.file === 'string') {
        if (!files.has(answer.id)) files.set(answer.id, new Set());
        files.get(answer.id).add(answer.file);
      }
    }
    const text = [];
    for (const [id, found] of files) {
      const item = pending.get(id);
      if (!item || found.size !== 1) continue;
      const file = [...found][0];
      if (item.kind === 'code' && checked.get(item.node) === item.node.textContent && item.text === item.node.textContent) decorate(item.node, item.path, file);
      if (item.kind === 'text' && item.node.isConnected && item.node.data === item.value) text.push({...item, file});
    }
    text.sort((a, b) => a.node === b.node ? b.start - a.start : 0);
    for (const item of text) {
      const after = item.node.splitText(item.end), middle = item.node.splitText(item.start), span = document.createElement('span');
      span.textContent = middle.data;
      decorate(span, item.path, item.file);
      middle.replaceWith(span);
      item.node = after;
    }
    for (const id of Array.isArray(e.data.asked) ? e.data.asked : []) if (typeof id === 'string') pending.delete(id);
  });
  function activate(e) {
    const path = e.target.closest?.('.orca-path');
    if (!path || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    if (e.type === 'click' ? e.button !== 0 : e.key !== 'Enter') return;
    parent.postMessage({type:'orca-chat-open', path:path.dataset.orcaFile}, location.origin);
  }
  document.addEventListener('click', activate);
  document.addEventListener('keydown', activate);
})();</script>`;

const BLOCKS = `<script id="cmux-chat-blocks">(() => {
  let pending = false;
  function schedule() {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      for (const block of document.querySelectorAll('.markdown-code')) {
        if (block.dataset.kind === 'ui') continue;
        const kind = block.querySelector('.code-lang')?.textContent.trim() === 'text' ? 'quote' : 'code';
        if (block.dataset.kind !== kind) block.dataset.kind = kind;
      }
    });
  }
  if (typeof MutationObserver === 'function')
    new MutationObserver(schedule).observe(document, {childList:true, subtree:true, characterData:true});
  schedule();
})();</script>`;

// The sidecar scrolls before it knows the final row heights. Follow later growth
// until the reader scrolls up to read an earlier message.
const STICK = `<script id="cmux-chat-stick">(() => {
  let el, pinned = true, frame = 0, drag = null, dragging = false, lastTop = 0, touchY, downUntil = 0;
  const gap = () => el.scrollHeight - el.clientHeight - el.scrollTop;
  function schedule() {
    if (!frame) frame = requestAnimationFrame(() => {
      frame = 0;
      if (el && pinned && gap() > 2) el.scrollTop = el.scrollHeight;
    });
  }
  const sizes = typeof ResizeObserver === 'function' && new ResizeObserver(schedule);
  const changes = typeof MutationObserver === 'function' && new MutationObserver(sync);
  function sync(records = []) {
    const next = document.getElementById('messages'), replaced = next !== el;
    if (replaced) { el = next; drag = null; downUntil = 0; touchY = undefined; }
    if (replaced || records.some(r => r.target === el && r.type === 'childList') || !changes) {
      if (sizes) { sizes.disconnect(); if (el) for (const node of [el, ...el.children]) sizes.observe(node); }
      if (changes && replaced) {
        changes.disconnect();
        changes.observe(document, {childList: true, subtree: true});
        if (el) changes.observe(el, {childList: true, subtree: true, attributes: true, characterData: true});
      }
    }
    schedule();
  }
  if (!changes) setInterval(sync, 250);
  const on = (type, fn) => document.addEventListener(type, fn, {capture: true, passive: true});
  function intent(up) {
    downUntil = up ? 0 : performance.now() + 500;
    if (up) pinned = false;
    else if (el && gap() <= 2) { pinned = true; schedule(); }
  }
  on('wheel', e => { if (el?.contains(e.target) && e.deltaY) intent(e.deltaY < 0); });
  on('touchstart', e => { touchY = el?.contains(e.target) ? e.touches[0].clientY : undefined; });
  on('touchmove', e => {
    const y = e.touches[0].clientY;
    if (touchY !== undefined && y !== touchY) { intent(y > touchY); touchY = y; }
  });
  on('keydown', e => {
    if (e.key === 'End') { pinned = true; schedule(); }
    else if (['ArrowUp','PageUp','Home','ArrowDown','PageDown',' '].includes(e.key))
      intent(['ArrowUp','PageUp','Home'].includes(e.key) || (e.key === ' ' && e.shiftKey));
  });
  on('pointerdown', e => {
    if (el && e.target === el) { drag = e.pointerId; dragging = e.offsetX >= el.clientWidth; lastTop = el.scrollTop; }
  });
  on('pointermove', e => { if (drag === e.pointerId) dragging = true; });
  const release = e => { if (drag === e.pointerId) drag = null; };
  on('pointerup', release); on('pointercancel', release);
  on('scroll', e => {
    if (e.target !== el) return;
    if (drag !== null && dragging && el.scrollTop !== lastTop) { pinned = el.scrollTop > lastTop && gap() <= 80; lastTop = el.scrollTop; }
    else if (performance.now() < downUntil && gap() <= 80) pinned = true;
    schedule();
  });
  on('scrollend', e => { if (e.target === el) downUntil = 0; });
  on('visibilitychange', schedule); sync();
})();</script>`;

const UI = '<script id="cmux-chat-ui">' + readFileSync(new URL("./page/ui.js", import.meta.url), "utf8") + '</script>';
const UI_STYLE = '<style id="cmux-chat-ui-style">' + readFileSync(new URL("./page/ui.css", import.meta.url), "utf8") + '</style>';

const LOOK = '<script id="cmux-chat-look">' + readFileSync(new URL("./page/look.js", import.meta.url), "utf8") + '</script>';
const LOOK_STYLE = '<style id="cmux-chat-look-style">' + readFileSync(new URL("./page/look.css", import.meta.url), "utf8") + '</style>';

// No input box, and no request to another host, for example an image in a reply.
async function harden(res: Response | undefined, host: string, sidecar = false) {
  if (!res?.headers.get("content-type")?.startsWith("text/html")) return res;
  const headers = new Headers(res.headers);
  headers.set("content-security-policy", `default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' ws://${host}; object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'self'`);
  const text = (await res.text()).replace("</head>", () => `${sidecar ? FOCUS + PATHS + STICK + BLOCKS + UI + UI_STYLE + LOOK + LOOK_STYLE : ""}<style>:root{--font-size-base:16px!important;--font-size-code:14px!important}:is(${WIDE}){max-width:none!important;padding-left:16px;padding-right:16px}${TERMINAL}${sidecar ? BLOCK_STYLE : ""}#chat-card{display:none!important}</style></head>`);
  return new Response(text, { status: res.status, headers });
}

const serve = Bun.serve as any;
(Bun as any).serve = (options: any) => {
  liveServer((ws, raw) => options.websocket.message(ws, raw));
  return serve({
    ...options,
    async fetch(req: Request, server: any) {
      const url = new URL(req.url);
      if (TOKEN && [`/${TOKEN}/follow`, `/${TOKEN}/follow/state`, `/${TOKEN}/follow/pick`, `/${TOKEN}/follow/rename`, `/${TOKEN}/follow/close`, `/${TOKEN}/follow/move`, `/${TOKEN}/follow/open`, `/${TOKEN}/follow/paths`, "/cmux-open"].includes(url.pathname)) {
        if (!trusted(req) || req.method !== "GET") return new Response("forbidden", { status: 403 });
        if (url.pathname === "/cmux-open") return openLink(url);
        if (url.pathname.endsWith("/paths")) return stripAction(req, url, "paths");
        if (url.pathname.endsWith("/open")) return stripAction(req, url, "open");
        if (url.pathname.endsWith("/pick")) return stripAction(req, url, "pick");
        if (url.pathname.endsWith("/close")) return stripAction(req, url, "close");
        if (url.pathname.endsWith("/rename")) return stripAction(req, url, "rename");
        if (url.pathname.endsWith("/move")) return stripAction(req, url, "move");
        return harden(await follow(url), url.host);
      }
      if (req.method !== "GET" && req.method !== "HEAD") return new Response("read-only", { status: 405 });
      return harden(await options.fetch(req, server), url.host, true);
    },
    websocket: {
      ...options.websocket,
      message(ws: any, raw: any) {
        let msg: any;
        try {
          msg = JSON.parse(String(raw));
        } catch {}
        if (!READ_OPS.has(msg?.op)) return;
        options.websocket.message(ws, raw);
        if (msg.op === "subscribe") liveJoin(ws, msg.sessionId);
      },
    },
  });
};
