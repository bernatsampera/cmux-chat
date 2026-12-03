// Ways the helper can fail (written before the code).
// H01 A leftover survives startup or a close event, closes before two reads 1.5 s apart, or is not logged.
// H02 A terminal moved across windows, another URL, a markdown surface, or a terminal is lost.
// H03 The workspace changes during the delay and is closed anyway.
// H05 A page whose terminal this helper never saw alive (after a restart of cmux the id can be new) is closed.
// H06 cmux does not answer for 15 s: the helper stops, so the strip of every page goes away.
// H07 Closing a known chat page leaves its lone terminal behind, closes too soon, or closes twice.
// H07 The helper mistakes its own page close for a user close, or closes a workspace that had extra tabs.
// H07 A replacement page in another window, a missing workspace, or a changed workspace is overlooked.
// H07 A terminal never seen with its page, or a helper with close-with-page disabled, triggers a close.
// H04 Rename targets an unlisted workspace, loses user ownership, or changes quotes, shell text or newlines.
// H20 Move accepts chats from different projects, a non-chat workspace, the same workspace twice, or a bad place.
// H20 Move uses the wrong reorder parameter, runs after membership changes, does not refresh the list, or is not logged.
// H21 A signal is missed, a stale PID signals a reused process, a request is handled twice, or polling does not handle it.
// H21 A socket disappears, never answers, or receives a request different from the CLI protocol.
// H21 A pick selects the wrong project, mishandles a new chat, shows the wrong tab, or delays the visible workspace.
// H21 An already selected source or target moves again, a needed target move is skipped, or selection is not the first mutation.
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nudgeHelper, pidStart } from "../lib/common";
import { socketRpc } from "../lib/tabs";

const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const write = (file: string, data: unknown) => writeFileSync(file, JSON.stringify(data));
const pageClosed = (workspace_id: string, surface_id: string) => ({
  boot_id: "test", name: "surface.closed", workspace_id, surface_id, payload: { kind: "browser", origin: "tab_close" },
});

async function fake(dir: string) {
  const [verb, method] = process.argv.slice(2);
  if (verb === "events") {
    if (method === "--snapshot") return console.log('{"boot_id":"test"}');
    let sent = "";
    setInterval(() => {
      if (!existsSync(join(dir, "event"))) return;
      const event = readFileSync(join(dir, "event"), "utf8");
      if (event !== sent) console.log(sent = event);
    }, 30);
    return;
  }
  if (verb === "open") {
    appendFileSync(join(dir, "calls"), JSON.stringify({ method: verb, args: process.argv.slice(3) }) + "\n");
    return;
  }
  const params = JSON.parse(await Bun.stdin.text());
  if (existsSync(join(dir, "slow"))) process.exit(1);
  const treeFile = join(dir, "tree"), windows = read(treeFile);
  const spaces = windows.flatMap((w: any) => w.workspaces);
  appendFileSync(join(dir, "calls"), JSON.stringify({ method, params, at: Date.now() }) + "\n");
  const delayFile = join(dir, "delay-" + method);
  if (existsSync(delayFile)) {
    renameSync(delayFile, delayFile + ".used");
    await Bun.sleep(4500);
  }
  const hold = join(dir, "hold-pipe");
  if (method === "surface.move" && existsSync(hold)) {
    renameSync(hold, hold + ".used");
    Bun.spawn(["/bin/sleep", "12"], { stdin: "ignore", stdout: "inherit", stderr: "inherit" }).unref();
    process.exit(0);
  }
  switch (method) {
    case "surface.move": return console.log("{}");
    case "workspace.create": return console.log(JSON.stringify({ workspace_id: "old-pick" }));
    case "workspace.select":
      write(join(dir, "selected"), params.workspace_id);
      return console.log("{}");
    case "surface.list": return console.log(JSON.stringify({ workspace_id: params.workspace_id,
      surfaces: spaces.find((w: any) => w.id === params.workspace_id).panes.flatMap((p: any) => p.surfaces) }));
    case "surface.close": {
      const w = spaces.find((w: any) => w.id === params.workspace_id);
      for (const p of w.panes) p.surfaces = p.surfaces.filter((s: any) => s.id !== params.surface_id);
      write(treeFile, windows);
      write(join(dir, "event"), pageClosed(w.id, params.surface_id));
      return console.log("{}");
    }
    case "system.tree": return console.log(JSON.stringify({ windows: params.all_windows ? windows : [] }));
    case "workspace.list": {
      const workspaces = windows.find((w: any) => w.id === params.window_id).workspaces;
      const snapshot = JSON.stringify({ workspaces });
      const update = join(dir, "sidebar-age");
      if (existsSync(update)) {
        const { id, stamp } = read(update);
        const chat = workspaces.find((w: any) => w.id === id);
        if (chat) {
          renameSync(update, update + ".used");
          chat.description = chat.description.replace(/last active .+$/, stamp);
          write(treeFile, windows);
        }
      }
      return console.log(snapshot);
    }
    case "workspace.group.list": return console.log(JSON.stringify({ groups: [{ id: "g", idempotency_key: "project:/tmp/fake", member_workspace_ids: spaces.filter((w: any) => w.title !== "ungrouped" && !w.ungrouped).map((w: any) => w.id) }] }));
    case "notification.list": return console.log('{"notifications":[]}');
    case "workspace.close":
      // Like cmux: a workspace with a terminal (a running process) closes only with force.
      if (!params.force && spaces.find((w: any) => w.id === params.workspace_id)?.panes.some((p: any) => p.surfaces.some((s: any) => s.type === "terminal"))) process.exit(1);
      for (const w of windows) w.workspaces = w.workspaces.filter((s: any) => s.id !== params.workspace_id);
      break;
    case "workspace.rename": spaces.find((w: any) => w.id === params.workspace_id).title = params.title; break;
    case "workspace.reorder": {
      const window = windows.find((w: any) => w.workspaces.some((s: any) => s.id === params.workspace_id));
      const from = window.workspaces.findIndex((w: any) => w.id === params.workspace_id);
      const [workspace] = window.workspaces.splice(from, 1);
      const target = params.before_workspace_id ?? params.after_workspace_id;
      const at = window.workspaces.findIndex((w: any) => w.id === target);
      window.workspaces.splice(at + (params.after_workspace_id ? 1 : 0), 0, workspace);
      break;
    }
    case "workspace.action":
      if (params.action !== "set_description") throw Error(params.action);
      spaces.find((w: any) => w.id === params.workspace_id).description = params.description;
      break;
    default: throw Error(method);
  }
  write(treeFile, windows);
  console.log("{}");
}

async function test() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "close-rename-"))), uuid = () => crypto.randomUUID();
  const cli = join(dir, "cmux"), treeFile = join(dir, "tree"), log = join(dir, "helper.log"), socketPath = join(dir, "cmux.sock"), tabsPid = join(dir, "tabs.pid");
  writeFileSync(cli, "#!" + process.execPath + "\nimport " + JSON.stringify(import.meta.path), { mode: 0o700 });
  const term = () => ({ type: "terminal", id: uuid() });
  const page = (id = uuid()) => ({ type: "browser", id: uuid(), url: "http://127.0.0.1:47739/" + "a".repeat(64) + "/follow?cmux=" + id });
  const space = (...surfaces: object[]) => ({ id: uuid(), title: "old", panes: [{ id: uuid(), surfaces }] });
  const remote = term(), local = term(), leaving = term();
  const orphan = space(page(), page()), moved = space(page(remote.id)), live = space(page(local.id), local);
  const mixed = space(page(), { ...page(), url: "https://example.org" }), markdown = space(page(), { type: "markdown", id: uuid() });
  const rescued = space(page()), eventSpace = space(page(leaving.id), leaving);
  const chat = () => {
    const terminal = term(), browser = page(terminal.id);
    return { terminal, browser, workspace: space(terminal, browser) };
  };
  const ungrouped = chat(), destination = chat(), fromTab = chat();
  ungrouped.workspace.title = "ungrouped";
  ungrouped.workspace.panes[0].surfaces.push({ ...term(), selected_in_pane: true } as any);
  const shared = chat(), server = term();
  shared.workspace.panes.push({ id: uuid(), surfaces: [server] });
  destination.workspace.panes[0].surfaces = [destination.terminal];
  destination.workspace.panes.push({ id: uuid(), surfaces: [destination.browser] });
  const normal = chat(), replaced = chat(), extra = chat(), gone = chat(), altered = chat(), unseen = chat(), disabled = chat();
  const manual = [normal, replaced, extra, gone, altered, unseen];
  extra.workspace.panes.push({ id: uuid(), surfaces: [term()] });
  unseen.workspace.panes[0].surfaces = [unseen.browser];
  const own = chat(), ownLeaving = term(), ownPage = page(ownLeaving.id);
  own.workspace.panes[0].surfaces.push(ownLeaving, ownPage);
  write(treeFile, [{ id: uuid(), workspaces: [orphan, moved, live, mixed, markdown, rescued, eventSpace, own.workspace,
    shared.workspace, destination.workspace, fromTab.workspace, ungrouped.workspace, disabled.workspace, ...manual.map(c => c.workspace)] }, { id: uuid(), workspaces: [space(remote)] }]);
  const calls = () => existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n").map(l => JSON.parse(l)) : [];
  const results: { name: string; ok: boolean }[] = [];
  const check = (name: string, ok: boolean) => { results.push({ name, ok }); console.log(ok ? "PASS" : "FAIL", name); };
  const wait = async (predicate: () => boolean, ms = 4000) => {
    for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(30)) if (predicate()) return true;
    return false;
  };
  const socketFrames: string[] = [];
  const socketServer = createServer(socket => {
    let buffer = "";
    socket.on("data", async data => {
      buffer += data.toString();
      for (let newline; (newline = buffer.indexOf("\n")) >= 0;) {
        const framed = buffer.slice(0, newline), prefix = "_cmux_capability_v1 fake-capability ";
        buffer = buffer.slice(newline + 1);
        socketFrames.push(framed);
        const line = framed.startsWith(prefix) ? framed.slice(prefix.length) : framed;
        if (line === "auth fake-password") { socket.write("OK\n"); continue; }
        const request = JSON.parse(line);
        const child = Bun.spawn([cli, "rpc", request.method, "-"], {
          env: { ...process.env, FAKE_CMUX_DIR: dir }, stdin: Buffer.from(JSON.stringify(request.params)), stdout: "pipe", stderr: "pipe",
        });
        const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        socket.write(JSON.stringify(code === 0
          ? { id: request.id, ok: true, result: JSON.parse(out || "{}") }
          : { id: request.id, ok: false, error: { message: err.trim().split("\n")[0] || "cmux does not answer" } }) + "\n");
      }
    });
  });
  await new Promise<void>((resolve, reject) => socketServer.once("error", reject).listen(socketPath, resolve));
  const startHelper = (enabled: string, direct = false, watchdog = "15000") => Bun.spawn([process.execPath, join(import.meta.dir, "../lib/tabs.ts")], {
    env: { HOME: dir, PATH: "/usr/bin:/bin", CLAUDE_CONFIG_DIR: join(dir, "claude"), CODEX_HOME: join(dir, "codex"), ORCA_CHAT_STATE_DIR: dir, CMUX_BUNDLED_CLI_PATH: cli, FAKE_CMUX_DIR: dir,
      CMUX_SOCKET_PATH: socketPath, CMUX_SOCKET_PASSWORD: "fake-password", CMUX_SOCKET_CAPABILITY: "fake-capability", ORCA_CHAT_RPC: direct ? "socket" : "cli",
      ORCA_CHAT_WATCHDOG_MS: watchdog, ORCA_CHAT_CLOSE_WITH_PAGE: enabled },
    stdout: "ignore", stderr: Bun.file(log),
  });
  let helper = startHelper("1");
  let worker: ReturnType<typeof Bun.spawn> | undefined;
  let unrelated: ReturnType<typeof Bun.spawn> | undefined;
  const closed = (id: string) => calls().some(c => c.method === "workspace.close" && c.params.workspace_id === id);
  try {
    await wait(() => existsSync(join(dir, "chats.json")));
    const tree = read(treeFile);
    tree[0].workspaces.find((w: any) => w.id === rescued.id).panes[0].surfaces.push(term());
    write(treeFile, tree);
    await Bun.sleep(2500);
    check("H05 at start, a page whose terminal was never seen stays", !closed(orphan.id));
    const changed = read(treeFile);
    changed[0].workspaces.find((w: any) => w.id === eventSpace.id).panes[0].surfaces.pop();
    write(treeFile, changed);
    write(join(dir, "event"), { boot_id: "test", name: "surface.closed", surface_id: leaving.id });
    const shut = Date.now();
    check("H01 a close event cleans up before the periodic sweep", await wait(() => closed(eventSpace.id), 2700));
    const close = calls().find(c => c.method === "workspace.close" && c.params.workspace_id === eventSpace.id);
    check("H01 the close waits for a second all-window tree 1.5 s later", Boolean(close) && close.at >= shut + 1500 && calls().some(c => c.method === "system.tree" && c.params.all_windows && c.at >= shut + 1500 && c.at <= close.at));
    check("H02 H03 mixed, moved, live and rescued workspaces survive", [orphan, mixed, moved, live, markdown, rescued].every(w => !closed(w.id)));
    const file = join(dir, "project file.md"), vanished = join(dir, "gone.md");
    writeFileSync(vanished, "");
    renameSync(vanished, file);
    const requestOpen = (terminal: string, file: string) => {
      write(join(dir, "open.json"), { terminal, file, at: Date.now() });
      nudgeHelper(tabsPid);
    };
    const opens = () => calls().filter(c => c.method === "open");
    requestOpen(server.id, file);
    await Bun.sleep(350);
    requestOpen(destination.terminal.id, vanished);
    await Bun.sleep(350);
    requestOpen(destination.terminal.id, file);
    const opened = await wait(() => readFileSync(log, "utf8").includes("opened " + file + " next to chat " + destination.terminal.id));
    const args = [file, "--workspace", destination.workspace.id, "--pane", destination.workspace.panes[0].id, "--focus", "true"];
    check("H08 only the existing file and paired chat open, in the agent terminal pane", opened && opens().length === 1 && JSON.stringify(opens()[0].args) === JSON.stringify(args));
    const request = (workspace: string, title: string) => {
      write(join(dir, "rename.json"), { workspace, title, at: Date.now() });
      nudgeHelper(tabsPid);
    };
    request(mixed.id, "unlisted");
    await Bun.sleep(350);
    const title = "Quotes '\" $(echo hi)\nsecond line";
    request(live.id, title);
    check("H04 the next chat list confirms the exact title", await wait(() => read(join(dir, "chats.json")).projects[0].chats.some((c: any) => c.workspace === live.id && c.title === title)));
    const renames = calls().filter(c => c.method === "workspace.rename");
    check("H04 only a listed workspace gets a user rename", renames.length === 1 && renames[0].params.workspace_id === live.id && renames[0].params.title === title && renames[0].params.title_source === undefined);
    const move = (workspace: string, target: string, place: string, at = Date.now()) => {
      write(join(dir, "move.json"), { workspace, target, place, at });
      nudgeHelper(tabsPid);
    };
    const movesBefore = calls().filter(c => c.method === "workspace.reorder").length;
    move(live.id, live.id, "before", Date.now() + 1);
    await Bun.sleep(150);
    move(live.id, destination.workspace.id, "sideways", Date.now() + 2);
    await Bun.sleep(150);
    move(ungrouped.workspace.id, live.id, "after", Date.now() + 3);
    await Bun.sleep(350);
    check("H20 self, bad-place and non-project move requests call nothing", calls().filter(c => c.method === "workspace.reorder").length === movesBefore);
    move(live.id, destination.workspace.id, "after", Date.now() + 4);
    const didMove = await wait(() => calls().some(c => c.method === "workspace.reorder" && c.params.workspace_id === live.id));
    const reorder = calls().filter(c => c.method === "workspace.reorder").at(-1);
    const moveLog = `moved chat workspace ${live.id} after ${destination.workspace.id}`;
    check("H20 a valid move sends the exact reorder ids and side, logs it, and refreshes the strip", Boolean(didMove) &&
      reorder?.params.workspace_id === live.id && reorder.params.after_workspace_id === destination.workspace.id && reorder.params.before_workspace_id === undefined &&
      readFileSync(log, "utf8").includes(moveLog) && await wait(() => {
        const chats = read(join(dir, "chats.json")).projects[0].chats.map((c: any) => c.workspace);
        return chats.indexOf(live.id) === chats.indexOf(destination.workspace.id) + 1;
      }));
    const closeTab = (workspace: string, terminal: string) => {
      write(join(dir, "close.json"), { workspace, terminal, at: Date.now() });
      nudgeHelper(tabsPid);
    };
    for (const [workspace, terminal] of [[live.id, destination.terminal.id], [ungrouped.workspace.id, ungrouped.terminal.id]]) {
      const since = calls().length;
      closeTab(workspace, terminal);
      if (!await wait(() => calls().slice(since).some(c => c.method === "workspace.group.list"))) throw Error("close did not read project membership");
    }
    closeTab(fromTab.workspace.id, fromTab.terminal.id);
    const message = "closed chat workspace " + fromTab.workspace.id + " from its tab";
    check("H13 a tab close uses force, logs the workspace and removes it from the strip", await wait(() =>
      readFileSync(log, "utf8").includes(message) && !read(join(dir, "chats.json")).projects[0].chats.some((c: any) => c.workspace === fromTab.workspace.id)) &&
      calls().filter(c => c.method === "workspace.close" && c.params.workspace_id === fromTab.workspace.id && c.params.force === true).length === 1);
    check("H14 a mismatched terminal or an ungrouped chat stays open", !closed(live.id) && !closed(ungrouped.workspace.id) && !closed(destination.workspace.id));
    closeTab(shared.workspace.id, shared.terminal.id);
    check("H16 closing a shared workspace tab keeps the extra terminal", await wait(() =>
      readFileSync(log, "utf8").includes("closed chat surfaces in workspace " + shared.workspace.id)) &&
      !closed(shared.workspace.id) && read(treeFile)[0].workspaces.find((w: any) => w.id === shared.workspace.id)
        .panes.flatMap((p: any) => p.surfaces).map((t: any) => t.id).join() === server.id &&
      calls().some(c => c.method === "surface.close" && c.params.surface_id === shared.terminal.id && c.params.force));
    const before = read(treeFile);
    const ownPane = before[0].workspaces.find((w: any) => w.id === own.workspace.id).panes[0];
    ownPane.surfaces = ownPane.surfaces.filter((s: any) => s.id !== ownLeaving.id);
    write(treeFile, before);
    write(join(dir, "event"), { boot_id: "test", name: "surface.closed", surface_id: ownLeaving.id });
    if (!await wait(() => calls().some(c => c.method === "surface.close" && c.params.surface_id === ownPage.id))) throw Error("helper did not close its leftover page");
    await Bun.sleep(400);
    const shutPages = (chats: typeof manual) => {
      const tree = read(treeFile);
      for (const c of chats) tree[0].workspaces.find((w: any) => w.id === c.workspace.id).panes = [{ id: uuid(), surfaces: [c.terminal] }];
      write(treeFile, tree);
      writeFileSync(join(dir, "event"), chats.map(c => JSON.stringify(pageClosed(c.workspace.id, c.browser.id))).join("\n"));
    };
    const started = Date.now();
    shutPages(manual);
    if (!await wait(() => !read(join(dir, "chats.json")).projects[0].chats.some((c: any) => c.workspace === normal.workspace.id))) throw Error("page closure was not observed");
    const during = read(treeFile);
    during[1].workspaces.push(space(page(replaced.terminal.id)));
    during[0].workspaces = during[0].workspaces.filter((w: any) => w.id !== gone.workspace.id);
    during[0].workspaces.find((w: any) => w.id === altered.workspace.id).panes[0].surfaces.push(term());
    write(treeFile, during);
    await wait(() => closed(normal.workspace.id));
    writeFileSync(join(dir, "slow"), "");
    await Bun.sleep(15_000);
    const alive = helper.exitCode === null;
    renameSync(join(dir, "slow"), join(dir, "slow.off"));
    const back = Date.now();
    check("H06 after 15 s without answers the helper still runs and reads cmux again", alive && await wait(() => helper.exitCode === null && calls().some(c => c.method === "system.tree" && c.at > back), 12_000));
    const lines = readFileSync(log, "utf8").split("\n");
    check("H01 one log line per close", lines.filter(l => l.includes(eventSpace.id)).length === 1 && !lines.some(l => l.includes(orphan.id)));
    const closes = calls().filter(c => c.method === "workspace.close" && c.params.workspace_id === normal.workspace.id);
    const reads = calls().filter(c => c.method === "system.tree" && c.params.all_windows && c.at >= started && c.at <= closes[0]?.at);
    check("H07 one logged close after two all-window reads 1.5 s apart", closes.length === 1 && closes[0].params.force === true && !read(treeFile).some((w: any) => w.workspaces.some((s: any) => s.id === normal.workspace.id)) && reads.length >= 2 &&
      reads.at(-1).at - reads[0].at >= 1500 && lines.filter(l => l.endsWith("closed chat workspace " + normal.workspace.id + " after its page was closed")).length === 1);
    check("H07 the helper's own page close leaves the workspace open", !closed(own.workspace.id));
    check("H07 a replacement page in another window protects the terminal", !closed(replaced.workspace.id));
    check("H07 an extra pane before closure protects the workspace", !closed(extra.workspace.id));
    check("H07 a missing or changed workspace is skipped", !closed(gone.workspace.id) && !closed(altered.workspace.id));
    check("H07 an unseen terminal is skipped", !closed(unseen.workspace.id));
    helper.kill(); await helper.exited;
    write(join(dir, "event"), { boot_id: "test" });
    const prepared = read(treeFile), firstWindow = prepared[0];
    const sourceSpace = firstWindow.workspaces.find((w: any) => w.id === live.id);
    const sourceTerminal = sourceSpace.panes.flatMap((p: any) => p.surfaces).find((s: any) => s.id === local.id);
    sourceTerminal.selected_in_pane = true;
    const targetSpace = firstWindow.workspaces.find((w: any) => w.id === disabled.workspace.id);
    const targetSurfaces = targetSpace.panes.flatMap((p: any) => p.surfaces);
    const targetTerminal = targetSurfaces.find((s: any) => s.id === disabled.terminal.id);
    const targetPage = targetSurfaces.find((s: any) => s.id === disabled.browser.id);
    targetTerminal.selected_in_pane = targetPage.selected_in_pane = true;
    targetSpace.panes = [{ id: targetSpace.panes[0].id, surfaces: [targetTerminal] }, { id: uuid(), surfaces: [targetPage] }];
    write(treeFile, prepared);
    const restart = calls().length;
    helper = startHelper("0", true);
    if (!await wait(() => read(join(dir, "chats.json")).pid === helper.pid)) throw Error("disabled helper did not start");
    if (!await wait(() => calls().slice(restart).filter(c => c.method === "workspace.list").length >= 2)) throw Error("missing workspace list");
    await Bun.sleep(500);
    const pick = (from: string, to: string, signal = true) => {
      const at = Date.now();
      write(join(dir, "pick.json"), { from, to, at });
      if (signal) nudgeHelper(tabsPid);
      return at;
    };
    const helperPid = read(tabsPid);
    unrelated = Bun.spawn(["/bin/sleep", "30"]);
    write(tabsPid, { pid: unrelated.pid, pidStart: "definitely not this process start" });
    nudgeHelper(tabsPid);
    await Bun.sleep(100);
    let unrelatedAlive = true;
    try { process.kill(unrelated.pid, 0); } catch { unrelatedAlive = false; }
    check("H21 a stale tabs.pid does not signal a live unrelated process", unrelatedAlive);
    write(tabsPid, helperPid);
    unrelated.kill(); await unrelated.exited; unrelated = undefined;
    const from = live.panes[0].surfaces[1] as typeof local;
    const selected = join(dir, "selected");
    const click = calls().length;
    pick(from.id, disabled.terminal.id);
    await wait(() => existsSync(selected) && read(selected) === disabled.workspace.id);
    const path = calls().slice(click), mutations = path.filter(c => ["surface.move", "workspace.create", "workspace.select"].includes(c.method));
    await wait(() => readFileSync(log, "utf8").split("\n").some(line => line.includes(`-> ${disabled.terminal.id.slice(0, 8)}: selected`)));
    const pickLine = readFileSync(log, "utf8").split("\n").find(line => line.includes(`-> ${disabled.terminal.id.slice(0, 8)}: selected`)) ?? "";
    const noticed = Number(/noticed (\d+) ms/.exec(pickLine)?.[1]);
    check("H21 SIGUSR1 handles a pick under 100 ms and workspace.select is the first mutation when both tabs are selected",
      noticed < 100 && mutations.map(c => c.method).join() === "workspace.select" && read(selected) === disabled.workspace.id);
    await Bun.sleep(650);
    check("H21 a signal and fallback tick do not handle one pick twice", calls().slice(click).filter(c => c.method === "workspace.select" && c.params.workspace_id === disabled.workspace.id).length === 1);
    const requestFrame = socketFrames.find(line => line.includes('"method":"workspace.select"')) ?? "";
    const socketRequest = JSON.parse(requestFrame.slice("_cmux_capability_v1 fake-capability ".length));
    check("H21 the socket sends the CLI v2 shape with capability and password authentication",
      socketFrames.includes("_cmux_capability_v1 fake-capability auth fake-password") && socketRequest.method === "workspace.select" && socketRequest.params.workspace_id === disabled.workspace.id && typeof socketRequest.id === "string");
    check("H21 the pick log reports notice and request-to-selection time", /pick .*: selected, noticed \d+ ms, waited \d+ ms, took \d+ ms, shown \d+ ms/.test(readFileSync(log, "utf8")));

    const neededAt = calls().length;
    pick(from.id, destination.terminal.id);
    await wait(() => read(selected) === destination.workspace.id);
    const needed = calls().slice(neededAt).filter(c => ["surface.move", "workspace.select"].includes(c.method));
    check("H21 an unselected target moves before the workspace is shown, with no source move", needed.map(c => c.method).join() === "surface.move,workspace.select" &&
      needed[0].params.surface_id === destination.terminal.id);
    const wrongAt = calls().length;
    pick(from.id, ungrouped.terminal.id);
    await Bun.sleep(600);
    check("H21 a pick into another project does not mutate cmux", !calls().slice(wrongAt).some(c => ["surface.move", "workspace.create", "workspace.select"].includes(c.method)));
    const newAt = calls().length;
    pick(from.id, "new");
    await wait(() => read(selected) === "old-pick");
    check("H21 a new-chat pick keeps create then select behavior", calls().slice(newAt).filter(c => ["surface.move", "workspace.create", "workspace.select"].includes(c.method)).map(c => c.method).join() === "workspace.create,workspace.select");

    const missingError = await socketRpc("system.ping", {}, join(dir, "missing.sock"), undefined).then(() => "", error => String(error.message));
    const timeoutPath = join(dir, "timeout.sock"), timeoutServer = createServer(() => {});
    await new Promise<void>((resolve, reject) => timeoutServer.once("error", reject).listen(timeoutPath, resolve));
    const timeoutAt = Date.now();
    const timeout = await socketRpc("system.ping", {}, timeoutPath, undefined).then(() => "", error => String(error.message));
    const timeoutElapsed = Date.now() - timeoutAt;
    await new Promise<void>(resolve => timeoutServer.close(() => resolve()));
    check("H21 direct socket errors preserve missing-path and 5 second timeout refusals", /Socket not found at/.test(missingError) &&
      /system\.ping timed out after \d+ ms/.test(timeout) && timeoutElapsed >= 4900 && timeoutElapsed < 5500);

    helper.kill(); await helper.exited;
    const fallbackRestart = calls().length;
    helper = startHelper("0", true, "8000");
    if (!await wait(() => calls().slice(fallbackRestart).filter(c => c.method === "workspace.list").length >= 2)) throw Error("fallback helper did not start");
    const fallbackAt = pick(from.id, disabled.terminal.id, false);
    await wait(() => read(selected) === disabled.workspace.id, 1000);
    check("H21 the fallback interval handles a pick with no signal", calls().some(c => c.method === "workspace.select" && c.params.workspace_id === disabled.workspace.id && c.at >= fallbackAt && c.at - fallbackAt <= 700));

    // Start between watchdog ticks with a cold cache. Slow calls stay inside their
    // own deadline, but together outlast the current round.
    await Bun.sleep(3000);
    for (const m of ["system.tree", "workspace.group.list", "surface.move", "workspace.create"]) writeFileSync(join(dir, "delay-" + m), "");
    const watchdogAt = calls().length;
    pick(from.id, "new");
    if (!await wait(() => existsSync(join(dir, "delay-system.tree.used")))) throw Error("slow pick did not start");
    pick(from.id, destination.terminal.id);
    const switched = await wait(() => read(selected) === destination.workspace.id, 24000);
    await Bun.sleep(2500);
    check("watchdog lets the second pick finish and prevents a late selection", switched && read(selected) === destination.workspace.id &&
      !calls().slice(watchdogAt).some(c => c.method === "workspace.select" && c.params.workspace_id === "old-pick") && readFileSync(log, "utf8").includes("in pick, starting again"));

    writeFileSync(join(dir, "hold-pipe"), "");
    pick(destination.terminal.id, destination.terminal.id);
    if (!await wait(() => existsSync(join(dir, "hold-pipe.used")))) throw Error("pipe holder did not start");
    const held = Date.now();
    pick(ungrouped.terminal.id, ungrouped.terminal.id);
    check("an inherited pipe times out and the next ungrouped pick focuses its exact terminal",
      await wait(() => calls().some(c => c.method === "surface.move" && c.params.surface_id === ungrouped.terminal.id), 7500) &&
      Date.now() - held < 7500 && /surface.move timed out after \d+ ms/.test(readFileSync(log, "utf8")));
    shutPages([disabled]);
    if (!await wait(() => !read(join(dir, "chats.json")).projects[0].chats.some((c: any) => c.workspace === disabled.workspace.id))) throw Error("disabled helper did not see page close");
    await Bun.sleep(2000);
    check("H07 the environment switch keeps the terminal open", !closed(disabled.workspace.id));

    helper.kill(); await helper.exited;
    check("H08 sweeps with no background work leave descriptions alone", !calls().some(c => c.method === "workspace.action"));
    const claudeDir = join(dir, "claude"), codexDir = join(dir, "codex");
    mkdirSync(claudeDir); mkdirSync(codexDir);
    const stores = () => ({ sessions: {} as Record<string, object>, activeSessionsBySurface: {} as Record<string, object> });
    const store = { claude: stores(), codex: stores() };
    const fixture = (agent: "claude" | "codex", title: string, age: number | null) => {
      const { workspace, terminal } = chat(), id = uuid();
      const transcriptPath = join(agent === "claude" ? claudeDir : codexDir, id + ".jsonl");
      store[agent].activeSessionsBySurface[terminal.id] = { sessionId: id };
      store[agent].sessions[id] = { transcriptPath };
      return { id, terminal, transcriptPath, workspace: { ...workspace, title, latest_submitted_at: age === null ? null : new Date(Date.now() - age).toISOString() } };
    };
    const claude = fixture("claude", "Claude + chat", 120000), codex = fixture("codex", "Codex + chat", 120000);
    const fresh = fixture("claude", "Claude + chat", 10000), custom = fixture("claude", "My title", 120000);
    const empty = fixture("claude", "Claude + chat", null), outside = fixture("claude", "Claude + chat", 120000);
    const missing = fixture("claude", "Claude + chat", 120000), invalid = fixture("claude", "Claude + chat", 120000);
    const dots = fixture("codex", "Codex + chat", 120000), capped = fixture("codex", "Codex + chat", 120000);
    const ai = (aiTitle: string) => JSON.stringify({ type: "ai-title", aiTitle }) + "\n";
    writeFileSync(claude.transcriptPath, ai("Old name") + JSON.stringify({ text: "x".repeat(2 << 20) }) + "\n" + ai("Fix the queue"));
    for (const c of [fresh, custom, empty, outside]) writeFileSync(c.transcriptPath, ai("Should stay"));
    writeFileSync(missing.transcriptPath, ai("Outside the tail") + JSON.stringify({ text: "x".repeat(8 << 20) }) + "\n");
    writeFileSync(invalid.transcriptPath, ai("Old valid name") + ai("x".repeat(81)));
    for (const agent of ["claude", "codex"] as const) write(join(dir, agent + "-hook-sessions.json"), store[agent]);
    writeFileSync(join(codexDir, "session_index.jsonl"), [
      [codex.id, "Old name"], [codex.id, "One   two three four five six seven…"], [dots.id, "Six clean words end right here…"],
      [capped.id, "Investigate authentication failures affecting production..."],
    ].map(([id, thread_name]) => JSON.stringify({ id, thread_name })).join("\n"));
    const grouped = [claude, codex, fresh, custom, empty, missing, invalid, dots, capped].map(c => c.workspace);
    const stamp = "notes | last active 2026-11-28T08:07Z", marked = "orca: background | " + stamp;
    Object.assign(custom.workspace, { description: marked });
    Object.assign(empty.workspace, { description: marked });
    write(treeFile, [{ id: uuid(), workspaces: [...grouped, { ...outside.workspace, description: marked, ungrouped: true }] }]);
    const sessions = join(claudeDir, "sessions");
    mkdirSync(sessions);
    worker = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 60000)"], { env: { CMUX_SURFACE_ID: custom.terminal.id } });
    const session = { pid: worker.pid, sessionId: custom.id, procStart: pidStart(worker.pid), kind: "interactive" };
    const status = (status: string) => write(join(sessions, session.pid + ".json"), { ...session, status });
    const projectDir = join(claudeDir, "projects", "test");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, custom.id + ".jsonl"), "");
    status("shell");
    helper = startHelper("0");
    const renamed = (id: string) => calls().filter(c => c.method === "workspace.rename" && c.params.workspace_id === id);
    if (!await wait(() => readFileSync(log, "utf8").includes("named chat workspace " + capped.workspace.id))) throw Error("session title sweep did not finish");
    const descriptions = (id: string) => calls().filter(c => c.method === "workspace.action" && c.params.workspace_id === id).map(c => c.params.description);
    const firstMarker = descriptions(custom.workspace.id)[0];
    check("H15 shell publishes a timestamped background marker before notes and age with one write", descriptions(custom.workspace.id).length === 1 && /^orca: background \d{4}-\d\d-\d\dT\d\d:\d\dZ$/.test(firstMarker?.split(" | ")[0]) && firstMarker.endsWith(" | " + stamp));
    check("H15 an unknown tracked chat drops the undated marker and keeps its notes", descriptions(empty.workspace.id).length === 1 && descriptions(empty.workspace.id)[0] === stamp);
    const sessionName = (c: typeof claude, title: string, agent: string) => renamed(c.workspace.id)[0]?.params.title === title &&
      readFileSync(log, "utf8").split("\n").filter(l => l.endsWith(`named chat workspace ${c.workspace.id} from its ${agent} session title`)).length === 1;
    check("H08 Claude uses the last aiTitle in a large transcript", sessionName(claude, "Fix the queue", "claude"));
    check("H09 Codex uses the last index row, collapses spaces and keeps six words", sessionName(codex, "One two three four five six", "codex"));
    check("H09 Codex strips the ellipsis and respects the 48 character word boundary",
      sessionName(dots, "Six clean words end right here", "codex") && sessionName(capped, "Investigate authentication failures affecting", "codex"));
    check("H10 recent and unsubmitted chats stay untouched", [fresh, empty].every(c => !renamed(c.workspace.id).length));
    check("H11 custom titles, ungrouped chats and invalid session titles stay untouched", [custom, outside, invalid].every(c => !renamed(c.workspace.id).length));
    // Leave only failed lookups eligible and make a title available before the next sweep.
    appendFileSync(missing.transcriptPath, ai("Arrived later"));
    const current = read(treeFile);
    for (const w of current[0].workspaces) if ([fresh.workspace.id, empty.workspace.id].includes(w.id)) w.title = "Named by cmux";
    write(treeFile, current);
    const since = calls().length;
    if (!await wait(() => calls().slice(since).filter(c => c.method === "workspace.group.list").length >= 2, 12000)) throw Error("two later sweeps did not finish");
    check("H12 no title retry on later sweeps within five minutes", !renamed(missing.workspace.id).length);
    check("H15 unchanged work causes no repeat write", descriptions(custom.workspace.id).length === 1 && descriptions(empty.workspace.id).length === 1);
    status("busy");
    check("H15 resuming a busy turn replaces background with working", await wait(() => descriptions(custom.workspace.id)[1]?.startsWith("orca: working "), 9000));
    const faulty = read(treeFile), pair1 = chat(), pair2 = chat();
    Object.assign(pair1.terminal, { title: "trigger rename" });
    pair1.workspace.panes.push(...pair2.workspace.panes);
    faulty[0].workspaces.push(pair1.workspace);
    faulty[0].workspaces.find((w: any) => w.id === custom.workspace.id).description = "orca: working 2020-01-01T00:00Z | " + stamp;
    write(treeFile, faulty);
    check("H17 busy keeps and refreshes the marker even when tab naming fails", await wait(() =>
      descriptions(custom.workspace.id).length >= 3 && calls().some(c => c.method === "surface.action" && c.params.workspace_id === pair1.workspace.id), 9000)
      && descriptions(custom.workspace.id)[2].startsWith("orca: working ") && descriptions(custom.workspace.id)[2].endsWith(" | " + stamp));
    const beforeScan = calls().filter(c => c.method === "surface.action").length;
    writeFileSync(join(projectDir, custom.id + ".jsonl"), (JSON.stringify({ text: "x".repeat(8192) }) + "\n").repeat(640));
    status("idle");
    check("H18 an unfinished idle scan leaves the workspace marker in place", await wait(() =>
      calls().filter(c => c.method === "surface.action").length > beforeScan, 8000) &&
      descriptions(custom.workspace.id).at(-1).startsWith("orca: working "));
    await wait(() => readFileSync(log, "utf8").includes("state done " + custom.workspace.id), 8000);
    check("H15 ending work restores the exact notes and stamp", descriptions(custom.workspace.id).at(-1)?.startsWith("orca: done ") && descriptions(custom.workspace.id).at(-1).endsWith(" | " + stamp));
    check("H15 a non-project workspace loses its marker", descriptions(outside.workspace.id).join() === stamp);
    const ask = { type: "tool_use", id: "choice", name: "AskUserQuestion", input: { questions: [{ question: "Which?", options: [{ label: "One" }] }] } };
    const transcript = join(projectDir, custom.id + ".jsonl");
    const row = (type: string, item: object) => appendFileSync(transcript, JSON.stringify({ type, message: { content: [item] } }) + "\n");
    const count = descriptions(custom.workspace.id).length;
    const newer = "last active 2026-11-29T08:07Z";
    write(join(dir, "sidebar-age"), { id: custom.workspace.id, stamp: newer });
    row("assistant", ask);
    check("H19 an open question publishes waiting within one second", await wait(() => descriptions(custom.workspace.id).at(-1)?.startsWith("orca: waiting "), 1000));
    row("user", { type: "tool_result", tool_use_id: "choice" });
    check("H19 answering publishes done within one second", await wait(() => descriptions(custom.workspace.id).at(-1)?.startsWith("orca: done "), 1000));
    const updates = descriptions(custom.workspace.id);
    check("H19 both writers preserve the age and write each transition once", updates.length === count + 2 && updates.slice(0, count).every(text => text.endsWith(" | " + stamp)) &&
      updates.slice(count).every(text => text.endsWith(" | notes | " + newer)));
    const changes = readFileSync(log, "utf8").split("\n").filter(line => line.includes("state ")).map(line => line.slice(line.indexOf("state ")));
    check("H15 one log line per change", changes.sort().join() === ["background", "working", "done", "waiting", "done"].map(state => "state " + state + " " + custom.workspace.id)
      .concat(["state off " + outside.workspace.id, "state off " + empty.workspace.id]).sort().join());
  } catch (error) { check(String(error), false); }
  finally { unrelated?.kill(); worker?.kill(); helper.kill(); await helper.exited; await new Promise<void>(resolve => socketServer.close(() => resolve())); }
  const failed = results.filter(r => !r.ok).length;
  write(join(dir, "result.json"), { passed: results.length - failed, failed, results });
  console.log(results.length - failed + " passed, " + failed + " failed");
  console.log(join(dir, "result.json"));
  process.exitCode = Number(failed !== 0);
}
if (process.env.FAKE_CMUX_DIR) await fake(process.env.FAKE_CMUX_DIR);
else await test();
