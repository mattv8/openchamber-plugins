import { connectHost, type GuestProject, type GuestSessionRecord } from "@openchamber/sdk";
import { applyHostReady, mountBanner, mountEmpty, mountList, mountSpinner, mountText, type BannerHandle, type EmptyHandle, type ListHandle, type SpinnerHandle, type TextHandle } from "@openchamber/sdk/ui";
import { observe, rows, sameRows, type Row, type Seen } from "./long-running.js";

const root = document.getElementById("long-running-root");
if (!root) throw new Error("Missing long-running root");

const host = connectHost();
const bannerRoot = document.createElement("div");
const contentRoot = document.createElement("div");
const overflowRoot = document.createElement("div");
bannerRoot.id = "long-running-error";
contentRoot.id = "long-running-content";
overflowRoot.id = "long-running-overflow";
root.append(bannerRoot, contentRoot, overflowRoot);

let directory: string | null = null;
let projectId: string | null = null;
let dataProjectId: string | null = null;
let sessions: GuestSessionRecord[] = [];
let seen: Seen = new Map();
let hasSnapshot = false;
let noProject = false;
let error = false;
let generation = 0;
let sessionGeneration = 0;
let projectGeneration = 0;
let stopDirectory: (() => void) | undefined;
let stopProjects: (() => void) | undefined;
let stopSessions: (() => void) | undefined;
let banner: BannerHandle | undefined;
let content: SpinnerHandle | EmptyHandle | ListHandle | undefined;
let contentKind: "loading" | "no-project" | "empty" | "rows" | "none" = "none";
let list: ListHandle | undefined;
let displayedRows: Row[] = [];
let overflow: TextHandle | undefined;
let displayedHidden = 0;

function render(): void {
  if (error && !banner) {
    banner = mountBanner(bannerRoot, { tone: "error", title: "Could not load sessions", action: { label: "Try again", onClick: subscribe } });
  } else if (!error && banner) {
    banner.dispose();
    banner = undefined;
  }
  const result = rows(seen, sessions, Date.now());
  const kind = result.rows.length ? "rows" : error ? "none" : noProject ? "no-project" : hasSnapshot ? "empty" : "loading";
  if (kind !== contentKind) {
    content?.dispose();
    content = undefined;
    list = undefined;
    contentKind = kind;
    if (kind === "loading") content = mountSpinner(contentRoot, { size: "sm", label: "Loading sessions" });
    if (kind === "no-project") content = mountEmpty(contentRoot, { title: "No project for this folder" });
    if (kind === "empty") content = mountEmpty(contentRoot, {
      title: "No long-running tools",
      body: "Sessions appear here once a turn stays on one tool for 1 minute. Time counts from when this section first saw it.",
    });
    if (kind === "rows") {
      list = mountList(contentRoot, {
        items: result.rows,
        ariaLabel: "Long-running tools. Times are counted from when this section first saw each tool. Select a session to open it.",
        onSelect: id => { void host.openSession(id).catch(console.warn); },
      });
      content = list;
      displayedRows = result.rows;
    }
  } else if (list && !sameRows(displayedRows, result.rows)) {
    list.update({ items: result.rows });
    displayedRows = result.rows;
  }
  if (result.hidden !== displayedHidden) {
    overflow?.dispose();
    overflow = undefined;
    displayedHidden = result.hidden;
    if (result.hidden) {
      overflow = mountText(overflowRoot, { text: `${result.hidden} more not shown` });
      const text = overflowRoot.firstElementChild;
      if (text instanceof HTMLElement) text.style.color = "var(--surface-muted-foreground, var(--oc-muted))";
    }
  }
}

function fail(reason: unknown): void {
  console.warn(reason);
  error = true;
  render();
}

function selectProject(projects: GuestProject[], currentDirectory: string): GuestProject | undefined {
  const current = currentDirectory.replaceAll("\\", "/").replace(/\/+$/, "") || "/";
  return projects.filter(project => {
    const path = project.directory.replaceAll("\\", "/").replace(/\/+$/, "") || "/";
    return current === path || current.startsWith(path === "/" ? "/" : `${path}/`);
  }).sort((a, b) => b.directory.length - a.directory.length)[0];
}

function watchSessions(id: string, currentGeneration: number): void {
  stopSessions?.();
  stopSessions = undefined;
  const currentSessionGeneration = ++sessionGeneration;
  void host.onSessions(id, snapshot => {
    if (currentGeneration !== generation || currentSessionGeneration !== sessionGeneration) return;
    const failed = snapshot.state === "error" || snapshot.coverage.some(item => item.state === "error");
    const complete = snapshot.state === "ready" && snapshot.coverage.every(item => item.state === "ready");
    if (complete) {
      sessions = snapshot.sessions;
    } else {
      const readyDirectories = new Set(snapshot.coverage.filter(item => item.state === "ready").map(item => item.directory));
      if (readyDirectories.size === 0) {
        if (failed) fail("Session subscription reported an error");
        return;
      }
      const available = [
        ...sessions.filter(session => !readyDirectories.has(session.directory)),
        ...snapshot.sessions.filter(session => readyDirectories.has(session.directory)),
      ];
      sessions = [...new Map(available.map(session => [session.id, session])).values()];
    }
    dataProjectId = id;
    seen = observe(seen, sessions, Date.now());
    hasSnapshot = true;
    noProject = false;
    if (failed) {
      console.warn("Session subscription reported an error");
      error = true;
    } else if (complete) error = false;
    render();
  }).then(stop => {
    if (currentGeneration !== generation || currentSessionGeneration !== sessionGeneration) stop();
    else stopSessions = stop;
  }).catch(reason => {
    if (currentGeneration === generation && currentSessionGeneration === sessionGeneration) fail(reason);
  });
}

function subscribe(): void {
  const currentGeneration = ++generation;
  ++projectGeneration;
  ++sessionGeneration;
  stopDirectory?.();
  stopProjects?.();
  stopSessions?.();
  stopProjects = undefined;
  stopSessions = undefined;
  let watchingDirectory: string | null | undefined;
  stopDirectory = host.onDirectory(nextDirectory => {
    if (currentGeneration !== generation || nextDirectory === watchingDirectory) return;
    watchingDirectory = nextDirectory;
    if (directory !== nextDirectory) {
      sessions = [];
      seen = new Map();
      dataProjectId = null;
      hasSnapshot = false;
      noProject = false;
      error = false;
      render();
    }
    directory = nextDirectory;
    const currentProjectGeneration = ++projectGeneration;
    stopProjects?.();
    stopProjects = undefined;
    stopSessions?.();
    stopSessions = undefined;
    ++sessionGeneration;
    projectId = null;
    if (!nextDirectory) {
      sessions = [];
      seen = new Map();
      dataProjectId = null;
      hasSnapshot = false;
      noProject = true;
      error = false;
      render();
      return;
    }
    void host.onProjects(snapshot => {
      if (currentGeneration !== generation || currentProjectGeneration !== projectGeneration) return;
      if (snapshot.state === "error") {
        fail("Project subscription reported an error");
        return;
      }
      if (snapshot.state !== "ready") return;
      const project = selectProject(snapshot.projects, nextDirectory);
      if (!project) {
        stopSessions?.();
        stopSessions = undefined;
        ++sessionGeneration;
        projectId = null;
        sessions = [];
        seen = new Map();
        dataProjectId = null;
        hasSnapshot = false;
        noProject = true;
        error = false;
        render();
      } else if (project.id !== projectId) {
        if (dataProjectId !== null && dataProjectId !== project.id) {
          sessions = [];
          seen = new Map();
          dataProjectId = null;
          hasSnapshot = false;
        }
        projectId = project.id;
        noProject = false;
        watchSessions(project.id, currentGeneration);
        render();
      }
    }).then(stop => {
      if (currentGeneration !== generation || currentProjectGeneration !== projectGeneration) stop();
      else stopProjects = stop;
    }).catch(reason => {
      if (currentGeneration === generation && currentProjectGeneration === projectGeneration) fail(reason);
    });
  });
}

host.onReady(context => applyHostReady(context, document.documentElement));
const resize = new ResizeObserver(() => {
  const height = Math.max(24, Math.min(480, Math.ceil(root.scrollHeight)));
  if (height === lastHeight) return;
  lastHeight = height;
  void host.setHeight(height).catch(console.warn);
});
let lastHeight = 0;
resize.observe(root);
render();
subscribe();
const interval = window.setInterval(render, 5_000);
window.addEventListener("pagehide", () => {
  ++generation;
  clearInterval(interval);
  resize.disconnect();
  stopDirectory?.();
  stopProjects?.();
  stopSessions?.();
  host.dispose();
}, { once: true });
