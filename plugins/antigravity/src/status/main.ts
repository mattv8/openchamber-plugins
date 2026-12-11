import { connectHost, type GuestProject, type GuestSessionRecord } from "@openchamber/sdk";
import { applyHostReady, mountBanner, mountList, mountSpinner, mountText, type BannerHandle, type ListHandle, type SpinnerHandle, type TextHandle } from "@openchamber/sdk/ui";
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
let projectsError = false;
let sessionsError = false;
let generation = 0;
let sessionGeneration = 0;
let projectGeneration = 0;
let stopDirectory: (() => void) | undefined;
let stopReady: (() => void) | undefined;
let stopProjects: (() => void) | undefined;
let stopSessions: (() => void) | undefined;
let banner: BannerHandle | undefined;
let content: { kind: "rows"; handle: ListHandle } | { kind: "line"; handle: SpinnerHandle | TextHandle } | undefined;
let contentKind: "loading" | "no-project" | "empty" | "rows" | "none" = "none";
let displayedRows: Row[] = [];
let overflow: TextHandle | undefined;
let displayedHidden = 0;

function render(): void {
  const error = projectsError || sessionsError;
  if (error && !banner) {
    banner = mountBanner(bannerRoot, { tone: "error", title: "Could not load sessions", action: { label: "Try again", onClick: subscribe } });
  } else if (!error && banner) {
    banner.dispose();
    banner = undefined;
  }
  const result = rows(seen, sessions, Date.now());
  const kind = result.rows.length ? "rows" : error ? "none" : noProject ? "no-project" : hasSnapshot ? "empty" : "loading";
  if (kind !== contentKind) {
    content?.handle.dispose();
    content = undefined;
    contentKind = kind;
    contentRoot.classList.toggle("long-running-line", kind !== "rows");
    if (kind === "loading") content = { kind: "line", handle: mountSpinner(contentRoot, { size: "sm", label: "Loading sessions" }) };
    if (kind === "no-project") content = { kind: "line", handle: mountText(contentRoot, { text: "No project for this folder" }) };
    if (kind === "empty") content = { kind: "line", handle: mountText(contentRoot, { text: "No long-running tools" }) };
    if (kind === "rows") {
      const list = mountList(contentRoot, {
        items: result.rows,
        ariaLabel: "Long-running tools. Times are counted from when this section first saw each tool. Select a session to open it.",
        onSelect: id => { void host.openSession(id).catch(console.warn); },
      });
      content = { kind: "rows", handle: list };
      displayedRows = result.rows;
    }
  } else if (content?.kind === "rows" && !sameRows(displayedRows, result.rows)) {
    content.handle.update({ items: result.rows });
    displayedRows = result.rows;
  }
  if (result.hidden !== displayedHidden) {
    overflow?.dispose();
    overflow = undefined;
    displayedHidden = result.hidden;
    if (result.hidden) {
      overflow = mountText(overflowRoot, { text: `${result.hidden} more not shown` });
    }
  }
}

function fail(source: "projects" | "sessions", reason: unknown): void {
  console.warn(reason);
  if (source === "projects") projectsError = true;
  else sessionsError = true;
  render();
}

function resetData(): void {
  sessions = [];
  seen = new Map();
  dataProjectId = null;
  hasSnapshot = false;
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
        if (failed) fail("sessions", "Session subscription reported an error");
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
    hasSnapshot = complete || sessions.length > 0;
    noProject = false;
    if (failed) {
      console.warn("Session subscription reported an error");
      sessionsError = true;
    } else if (complete) sessionsError = false;
    render();
  }).then(stop => {
    if (currentGeneration !== generation || currentSessionGeneration !== sessionGeneration) stop();
    else stopSessions = stop;
  }).catch(reason => {
    if (currentGeneration === generation && currentSessionGeneration === sessionGeneration) fail("sessions", reason);
  });
}

function watchProjects(nextDirectory: string, currentGeneration: number, currentProjectGeneration: number): void {
  void host.onProjects(snapshot => {
    if (currentGeneration !== generation || currentProjectGeneration !== projectGeneration) return;
    if (snapshot.state === "error") {
      fail("projects", "Project subscription reported an error");
      return;
    }
    if (snapshot.state !== "ready") return;
    projectsError = false;
    const project = selectProject(snapshot.projects, nextDirectory);
    if (!project) {
      stopSessions?.();
      stopSessions = undefined;
      ++sessionGeneration;
      projectId = null;
      resetData();
      noProject = true;
      sessionsError = false;
      render();
    } else if (project.id !== projectId) {
      if (dataProjectId !== null && dataProjectId !== project.id) {
        resetData();
        sessionsError = false;
      }
      projectId = project.id;
      noProject = false;
      watchSessions(project.id, currentGeneration);
      render();
    } else render();
  }).then(stop => {
    if (currentGeneration !== generation || currentProjectGeneration !== projectGeneration) stop();
    else stopProjects = stop;
  }).catch(reason => {
    if (currentGeneration === generation && currentProjectGeneration === projectGeneration) fail("projects", reason);
  });
}

function subscribe(): void {
  const currentGeneration = ++generation;
  ++projectGeneration;
  ++sessionGeneration;
  stopDirectory?.();
  stopReady?.();
  stopProjects?.();
  stopSessions?.();
  stopProjects = undefined;
  stopSessions = undefined;
  let watchingDirectory: string | null | undefined;
  let watchingOwner: string | null | undefined;
  const watchDirectory = (nextDirectory: string | null, nextOwner: string | null | undefined): void => {
    if (currentGeneration !== generation || (nextDirectory === watchingDirectory && nextOwner === watchingOwner)) return;
    watchingDirectory = nextDirectory;
    watchingOwner = nextOwner;
    if (directory !== nextDirectory || (nextOwner !== undefined && nextOwner !== projectId)) {
      resetData();
      noProject = false;
      projectsError = false;
      sessionsError = false;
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
    if (!nextDirectory || nextOwner === null) {
      resetData();
      noProject = true;
      projectsError = false;
      sessionsError = false;
      render();
      return;
    }
    if (nextOwner !== undefined) {
      projectId = nextOwner;
      noProject = false;
      watchSessions(nextOwner, currentGeneration);
      render();
    } else {
      watchProjects(nextDirectory, currentGeneration, currentProjectGeneration);
    }
  };
  stopReady = host.onReady(context => {
    const owner = "projectId" in context && (typeof context.projectId === "string" || context.projectId === null)
      ? context.projectId
      : undefined;
    watchDirectory(context.directory, owner);
  });
  stopDirectory = host.onDirectory(nextDirectory => {
    if (nextDirectory !== watchingDirectory) watchDirectory(nextDirectory, undefined);
  });
}

host.onReady(context => applyHostReady(context, document.documentElement));
let lastHeight = 0;
const resize = new ResizeObserver(() => {
  const height = Math.max(24, Math.min(480, Math.ceil(root.scrollHeight)));
  if (height === lastHeight) return;
  lastHeight = height;
  void host.setHeight(height).catch(console.warn);
});
resize.observe(root);
render();
subscribe();
const interval = window.setInterval(render, 5_000);
window.addEventListener("pagehide", () => {
  ++generation;
  clearInterval(interval);
  resize.disconnect();
  stopDirectory?.();
  stopReady?.();
  stopProjects?.();
  stopSessions?.();
  host.dispose();
}, { once: true });
