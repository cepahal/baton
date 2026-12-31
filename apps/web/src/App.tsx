import type { CanvasPoint, CanvasPositions, DomainLabel, MeResponse } from "@baton/core";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { CanvasSettings } from "./components/CanvasSettings.js";
import { Composer, type Conversation, Conversations } from "./components/Composer.js";
import { Canvas } from "./components/canvas/Canvas.js";
import { NotePreview } from "./components/canvas/NotePreview.js";
import { DelegationSettings } from "./components/DelegationSettings.js";
import { FeedColumn } from "./components/feed/FeedColumn.js";
import { FilesView } from "./components/files/FilesView.js";
import { HandoffDialog } from "./components/handoff/HandoffDialog.js";
import { HandoffTray } from "./components/handoff/HandoffTray.js";
import { SessionActions, TeamSessionList } from "./components/McpSessionActions.js";
import { MySessionDetails } from "./components/MySessions.js";
import { Opening } from "./components/Opening.js";
import { PanelBoundary } from "./components/PanelBoundary.js";
import { RemoteComputePanel } from "./components/RemoteComputePanel.js";
import { SantaroUsage } from "./components/SantaroUsage.js";
import { Sidebar } from "./components/Sidebar.js";
import { VaultBadge } from "./components/VaultBadge.js";
import { useAgentCatalog } from "./hooks/useAgentCatalog.js";
import { useCanvasPositions } from "./hooks/useCanvasPositions.js";
import { useConnection } from "./hooks/useConnection.js";
import { useHandoffs } from "./hooks/useHandoffs.js";
import {
  publishLocalSession,
  useLocalClaims,
  useLocalPoll,
  useLocalSessions,
  useLocalUsage,
} from "./hooks/useLocalSessions.js";
import { useNotes } from "./hooks/useNotes.js";
import { useNow } from "./hooks/useNow.js";
import { usePresence } from "./hooks/usePresence.js";
import { useSessions } from "./hooks/useSessions.js";
import { useStoreSessionIds } from "./hooks/useStore.js";
import { saveDomain } from "./lib/canvas-api.js";
import {
  buildCanvas,
  cardKey,
  dedupe,
  familyLayout,
  isSantaro,
  personalLayout,
  placeDrop,
} from "./lib/canvas-model.js";
import { familyOf } from "./lib/delegation-family.js";
import { type HandoffDrag, SESSION_DRAG_TYPE } from "./lib/drag.js";
import { EventStore } from "./lib/event-store.js";
import { loadSender } from "./lib/handoff-api.js";
import {
  embedded,
  expandBaton,
  mcpDisplayMode,
  mcpNarrow,
  mcpSnapshot,
  subscribeMcp,
  subscribeMcpWidth,
} from "./lib/mcp-app.js";
import { randomNoteColor } from "./lib/notes-api.js";
import { type Arrangement, LAYOUT_KEY, readLayout, writeLayout } from "./lib/saved-layout.js";
import { deleteSession } from "./lib/sessions.js";
import { isLive } from "./lib/time.js";
import { HandoffPage } from "./pages/HandoffPage.js";

const PANEL_EXIT_MS = 200;

export function App({ me }: { me: MeResponse | undefined }) {
  const [store] = useState(() => new EventStore({ schedule: (flush) => setTimeout(flush, 16) }));
  const snapshot = useSyncExternalStore(subscribeMcp, mcpSnapshot);
  const displayMode = useSyncExternalStore(subscribeMcp, mcpDisplayMode);
  const narrow = useSyncExternalStore(subscribeMcpWidth, mcpNarrow);
  const loopback =
    typeof location !== "undefined" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
  const agentSettings = useAgentCatalog(embedded || loopback);
  const [canvasExpanded, setCanvasExpanded] = useState(false);
  const [reviewId, setReviewId] = useState<string>();
  const [displayError, setDisplayError] = useState<string>();
  const canvas = useCanvasPositions();
  const [live, setLive] = useState(false);
  const handoffs = useHandoffs(live);
  const teamNotes = useNotes();
  const personalNotes = useNotes(true);
  const connection = useConnection(
    store,
    canvas.onMessage,
    handoffs.onMessage,
    teamNotes.onMessage,
  );
  const socketOpen = connection.state.status === "open";
  useEffect(() => setLive(socketOpen), [socketOpen]);
  const seenIds = useStoreSessionIds(store);
  const [refresh, setRefresh] = useState(0);
  const sessionsState = useSessions(`${seenIds}|${refresh}`);
  const { sessions: listed, error, loaded } = sessionsState;
  const visibleSessions = snapshot?.sessions ?? listed;
  const now = useNow(1000);
  const sessions = useMemo(
    () => dedupe(visibleSessions).sort((a, b) => b.lastActivity.localeCompare(a.lastActivity)),
    [visibleSessions],
  );
  const [openId, setOpenId] = useState<string | undefined>(undefined);

  const desktopDelegation = useLocalPoll<{ runs: Conversation[] }>(
    loopback && !embedded ? "/local/delegation" : undefined,
    1000,
  );
  const delegation = embedded ? snapshot?.delegation : desktopDelegation;
  const [opening, setOpening] = useState(
    () =>
      !embedded &&
      typeof location !== "undefined" &&
      new URLSearchParams(location.search).has("launch") &&
      !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  const closeOpening = useCallback(() => setOpening(false), []);
  const localPoll = useLocalSessions();
  const local = snapshot?.localSessions ?? localPoll;
  const sidebar = useMemo(() => dedupe([...sessions, ...local]), [sessions, local]);
  const byId = useMemo(() => new Map(sidebar.map((s) => [s.sessionId, s])), [sidebar]);
  const [view, setView] = useState<"team" | "mine" | "files" | "compute" | "settings">(
    embedded || loopback ? "mine" : "team",
  );
  const personal = view === "mine";
  const [savedLayout] = useState(() => readLayout(browserStorage()?.getItem(LAYOUT_KEY)));
  const [flow, setFlow] = useState(savedLayout.flow);
  const [arrangements, setArrangements] = useState(savedLayout.arrangements);
  const { positions, pinned } = arrangements[flow];
  const arrange = useCallback(
    (change: (current: Arrangement) => Arrangement) =>
      setArrangements((all) => ({ ...all, [flow]: change(all[flow]) })),
    [flow],
  );
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set(savedLayout.hidden));
  const [placed, setPlaced] = useState<ReadonlySet<string>>(() => new Set(savedLayout.placed));
  const localUsage = useLocalUsage(personal && !embedded);
  const localClaims = useLocalClaims(loopback || embedded);
  const notes = personal ? personalNotes : teamNotes;
  const canvasHandoffs = snapshot?.handoffs ?? handoffs.handoffs;
  const [canvasRun, setCanvasRun] = useState(savedLayout.conversation);
  useEffect(() => {
    try {
      browserStorage()?.setItem(
        LAYOUT_KEY,
        writeLayout({
          flow,
          arrangements,
          hidden: [...hidden],
          placed: [...placed],
          conversation: canvasRun,
        }),
      );
    } catch {}
  }, [flow, arrangements, hidden, placed, canvasRun]);
  const focusRun = (id: string) => {
    setOpenId(undefined);
    setCanvasRun(id);
  };
  const runFilter = delegation ? canvasRun : "all";
  const selectedRun = delegation?.runs.find((run) => run.id === canvasRun);
  const personalSessions = useMemo(
    () =>
      local.filter(
        (session) =>
          !hidden.has(session.sessionId) &&
          (placed.has(session.sessionId) ||
            session.santaro?.title?.startsWith("Remote ·") === true ||
            (isSantaro(session) &&
              (runFilter === "all" ||
                session.sessionId === `santaro-prompt:${runFilter}` ||
                session.sessionId === `santaro-orchestrator:${runFilter}` ||
                session.santaro?.parentSessionId === `santaro-orchestrator:${runFilter}`))),
      ),
    [hidden, local, placed, runFilter],
  );
  const [publishError, setPublishError] = useState<string>();
  const [composing, setComposing] = useState<{ drag: HandoffDrag; to: string }>();

  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = useCallback((id: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }, []);
  const model = useMemo(
    () => buildCanvas(sessions, canvas.positions, { handoffs: canvasHandoffs, expanded }),
    [sessions, canvas.positions, canvasHandoffs, expanded],
  );
  const onCanvas = useMemo(
    () => model.groups.flatMap((g) => g.cards.map((c) => c.session.sessionId)),
    [model],
  );

  const layout = useMemo(
    () => personalLayout(personalSessions, positions, pinned, flow),
    [personalSessions, positions, pinned, flow],
  );
  useEffect(() => {
    const stale = Object.entries(layout).some(
      ([key, spot]) => positions[key]?.x !== spot.x || positions[key]?.y !== spot.y,
    );
    if (stale)
      arrange((current) => ({ ...current, positions: { ...current.positions, ...layout } }));
  }, [layout, positions, arrange]);
  const personalModel = useMemo(
    () => buildCanvas(personalSessions, layout, { personal: true, handoffs: canvasHandoffs }),
    [personalSessions, layout, canvasHandoffs],
  );
  const localIds = useMemo(() => new Set(local.map((session) => session.sessionId)), [local]);
  const movePersonal = useCallback(
    (moved: CanvasPositions) => {
      arrange((current) => ({
        positions: { ...current.positions, ...moved },
        pinned: new Set([...current.pinned, ...Object.keys(moved)]),
      }));
    },
    [arrange],
  );
  const dropPersonal = useCallback(
    (id: string, point: CanvasPoint) => {
      if (!localIds.has(id)) return;
      setHidden((current) => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
      setPlaced((current) => new Set(current).add(id));
      arrange((current) => ({
        positions: { ...current.positions, [cardKey(id)]: point },
        pinned: new Set(current.pinned).add(cardKey(id)),
      }));
    },
    [localIds, arrange],
  );
  const removePersonal = useCallback((id: string) => {
    setHidden((current) => new Set(current).add(id));
    setOpenId((current) => (current === id ? undefined : current));
  }, []);

  const { move, remove } = canvas;
  const [armedClear, setArmedClear] = useState(false);
  const clearCanvas = useCallback(() => {
    if (personal) {
      const ids = personalModel.groups.flatMap((g) => g.cards.map((c) => c.session.sessionId));
      setHidden((current) => new Set([...current, ...ids]));
      setPlaced((current) => new Set([...current].filter((id) => !ids.includes(id))));
      const cleared = new Set(ids.map(cardKey));
      const without = ({ positions, pinned }: Arrangement): Arrangement => ({
        positions: Object.fromEntries(
          Object.entries(positions).filter(([key]) => !cleared.has(key)),
        ),
        pinned,
      });
      setArrangements((all) => ({
        "top-to-bottom": without(all["top-to-bottom"]),
        "left-to-right": without(all["left-to-right"]),
      }));
    } else {
      remove(model.groups.flatMap((g) => g.cards.map((c) => c.key)));
    }
    setOpenId(undefined);
  }, [personal, personalModel, model, remove]);
  const drop = useCallback(
    (id: string, point: CanvasPoint, target?: string) => {
      const session = byId.get(id);
      if (!session) return;
      const family = familyOf(id, sidebar);
      const head = family[0] ?? session;
      const spot = placeDrop(head, point, model);
      const handoff = () => {
        if (target && target !== id)
          setComposing({ drag: { kind: "full", sessionId: id }, to: target });
      };
      const shared = new Set(sessions.map((item) => item.sessionId));
      if (shared.has(head.sessionId)) move({ [cardKey(head.sessionId)]: spot });
      const arranged = familyLayout(family, spot, flow);
      const unshared = family
        .map(({ sessionId }) => ({ id: sessionId, at: arranged[cardKey(sessionId)] ?? spot }))
        .filter((member) => !shared.has(member.id));
      if (unshared.length === 0) {
        handoff();
        return;
      }
      void (async () => {
        for (const member of unshared) await publishLocalSession(member.id, member.at);
      })().then(
        () => {
          setPublishError(undefined);
          setRefresh((value) => value + 1);
          handoff();
        },
        (error: Error) => setPublishError(error.message),
      );
    },
    [byId, model, move, sessions, sidebar, flow],
  );
  const moveShared = useCallback(
    (moved: CanvasPositions) => {
      const next = { ...moved };
      for (const [key, to] of Object.entries(moved)) {
        const from = canvas.positions[key];
        if (!from) continue;
        const [head, ...members] = familyOf(key.slice(cardKey("").length), sessions);
        if (!head || cardKey(head.sessionId) !== key) continue;
        for (const member of members) {
          const childKey = cardKey(member.sessionId);
          const at = canvas.positions[childKey];
          if (at && !moved[childKey])
            next[childKey] = { x: at.x + to.x - from.x, y: at.y + to.y - from.y };
        }
      }
      move(next);
    },
    [canvas.positions, sessions, move],
  );
  const open = useCallback((id: string) => setOpenId((cur) => (cur === id ? undefined : id)), []);
  const removeCard = useCallback(
    (id: string) => {
      const [head, ...members] = familyOf(id, sessions);
      const ids = head?.sessionId === id ? [id, ...members.map((m) => m.sessionId)] : [id];
      remove(ids.map(cardKey));
      setOpenId((cur) => (cur && ids.includes(cur) ? undefined : cur));
    },
    [remove, sessions],
  );
  const [domainError, setDomainError] = useState<string | undefined>(undefined);
  const setDomain = useCallback(
    (id: string, label: DomainLabel | null) => {
      saveDomain({ sessionId: id }, label, personal).then(
        () => {
          setDomainError(undefined);
          setRefresh((n) => n + 1);
        },
        (err: unknown) => setDomainError(err instanceof Error ? err.message : String(err)),
      );
    },
    [personal],
  );

  const startHandoff = useCallback(
    (drag: HandoffDrag, to: string) => setComposing({ drag, to }),
    [],
  );

  const [previewId, setPreviewId] = useState<string | undefined>(undefined);
  const previewing = notes.notes.find((n) => n.id === previewId);
  const { create: createNote, update: updateNote, attach: attachNote } = notes;
  const noteCreate = useCallback(
    (point: CanvasPoint, files?: File[]) => {
      const author = loadSender(browserStorage());
      void createNote({
        x: point.x,
        y: point.y,
        color: randomNoteColor(),
        ...(personal ? { canvas: canvasRun } : {}),
        ...(author ? { author } : {}),
      }).then((note) => {
        if (!personal && note && files && files.length > 0) void attachNote(note.id, files);
      });
    },
    [createNote, attachNote, personal, canvasRun],
  );
  const noteMove = useCallback(
    (id: string, p: CanvasPoint) => updateNote(id, { x: p.x, y: p.y }),
    [updateNote],
  );
  const noteText = useCallback(
    (id: string, text: string) => updateNote(id, { text }),
    [updateNote],
  );
  const noteFiles = useCallback(
    (id: string, files: File[]) => void attachNote(id, files),
    [attachNote],
  );

  const teamContains = (id: string) => sessions.some((session) => session.sessionId === id);
  async function share(id: string) {
    const session = byId.get(id);
    if (!session) throw new Error("This session is no longer available.");
    await publishLocalSession(id, placeDrop(session, { x: 100, y: 100 }, model));
    setRefresh((value) => value + 1);
  }
  async function prepareHandoff(from: string, to: string) {
    if (!teamContains(to)) throw new Error("Share the receiving session to Team Sessions first.");
    if (!teamContains(from)) {
      await share(from);
      if (embedded)
        await new Promise<void>((resolve, reject) => {
          const check = () => {
            if (!mcpSnapshot()?.sessions.some((session) => session.sessionId === from)) return;
            clearTimeout(timer);
            unsubscribe();
            resolve();
          };
          const unsubscribe = subscribeMcp(check);
          const timer = setTimeout(() => {
            unsubscribe();
            reject(
              new Error(
                "The team hub hasn't received the session yet. Try again once it appears in Team Sessions.",
              ),
            );
          }, 12_000);
          check();
        });
    }
    startHandoff({ kind: "full", sessionId: from }, to);
  }
  const requestHandoff = (drag: HandoffDrag, to: string) => {
    if (!personal) {
      startHandoff(drag, to);
      return;
    }
    if (drag.kind === "note") return;
    if (drag.kind !== "full") {
      setPublishError("Open the shared session in Team Sessions to send a snippet.");
      return;
    }
    setPublishError(undefined);
    void prepareHandoff(drag.sessionId, to).catch((error: unknown) => {
      setPublishError(error instanceof Error ? error.message : "Could not start the handoff.");
    });
  };

  function actions(session: (typeof sidebar)[number], personal: boolean) {
    return (
      <SessionActions
        key={session.sessionId}
        session={session}
        targets={sessions}
        personal={personal}
        onPreview={setPreviewId}
        notes={notes.notes.filter((note) => note.sessionId === session.sessionId)}
        {...(personal && !teamContains(session.sessionId)
          ? {
              onShare: async () => {
                await share(session.sessionId);
                setView("team");
              },
            }
          : {})}
        onHandoff={(to) => prepareHandoff(session.sessionId, to)}
      />
    );
  }

  const shownId =
    openId !== undefined &&
    (personal ? localIds.has(openId) : embedded ? teamContains(openId) : onCanvas.includes(openId))
      ? openId
      : undefined;
  const { value: panelId, leaving: panelLeaving } = usePresence(shownId, PANEL_EXIT_MS);
  const openInfo =
    panelId === undefined
      ? undefined
      : personal
        ? local.find((session) => session.sessionId === panelId)
        : byId.get(panelId);
  const problem =
    publishError ??
    canvas.error ??
    domainError ??
    notes.error ??
    displayError ??
    snapshot?.teamError ??
    (embedded ? connection.state.error : undefined);

  const compactCanvas = narrow && canvasExpanded;
  const exitFullscreen = !narrow && displayMode === "fullscreen";
  const mineTabRef = useRef<HTMLButtonElement>(null);
  const teamTabRef = useRef<HTMLButtonElement>(null);
  const filesTabRef = useRef<HTMLButtonElement>(null);
  const computeTabRef = useRef<HTMLButtonElement>(null);
  const settingsTabRef = useRef<HTMLButtonElement>(null);
  const localTabs = loopback || embedded;
  const files = view === "files";
  const compute = view === "compute";
  const settings = view === "settings";
  const canvasView = !files && !compute && !settings;

  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const order: (typeof view)[] = localTabs
      ? ["mine", "team", "files", "compute"]
      : ["mine", "team"];
    if (localTabs) order.push("settings");
    const at = Math.max(0, order.indexOf(view));
    const next =
      order[(at + (event.key === "ArrowRight" ? 1 : order.length - 1)) % order.length] ?? "mine";
    setView(next);
    const refs = {
      mine: mineTabRef,
      team: teamTabRef,
      files: filesTabRef,
      compute: computeTabRef,
      settings: settingsTabRef,
    };
    refs[next].current?.focus();
  };

  return (
    <Conversations.Provider value={delegation?.runs ?? []}>
      {opening && <Opening close={closeOpening} ready={socketOpen} />}
      <div
        inert={opening}
        className={`app${panelId ? " has-panel" : ""}${embedded ? " mcp-app" : ""}${compactCanvas ? " mcp-canvas-expanded" : ""}`}
      >
        <Sidebar
          sessions={sidebar}
          error={error}
          loaded={loaded}
          onCanvas={onCanvas}
          now={now}
          connection={connection.state}
          onRetry={connection.retryNow}
          teamError={snapshot?.teamError}
          local={loopback || embedded}
        />
        <nav className="workspace-tabs" aria-label="Session views">
          <div
            className="workspace-tablist"
            role="tablist"
            aria-label="Session views"
            onKeyDown={handleTabKeyDown}
          >
            <button
              ref={mineTabRef}
              type="button"
              role="tab"
              aria-selected={view === "mine"}
              tabIndex={view === "mine" ? 0 : -1}
              onClick={() => setView("mine")}
            >
              My Sessions
            </button>
            <button
              ref={teamTabRef}
              type="button"
              role="tab"
              aria-selected={view === "team"}
              tabIndex={view === "team" ? 0 : -1}
              onClick={() => setView("team")}
              onDragOver={(event) => {
                if (Array.from(event.dataTransfer.types).includes(SESSION_DRAG_TYPE))
                  event.preventDefault();
              }}
              onDrop={(event) => {
                const id = event.dataTransfer.getData(SESSION_DRAG_TYPE);
                if (!id) return;
                event.preventDefault();
                setView("team");
                drop(id, { x: 100, y: 100 });
              }}
            >
              Team Sessions
            </button>
            {localTabs && (
              <button
                ref={filesTabRef}
                type="button"
                role="tab"
                aria-selected={files}
                tabIndex={files ? 0 : -1}
                onClick={() => setView("files")}
              >
                Files
                {localClaims && localClaims.claims.length > 0 ? (
                  <span className="tab-count">{localClaims.claims.length}</span>
                ) : null}
              </button>
            )}
            {localTabs && (
              <button
                ref={computeTabRef}
                type="button"
                role="tab"
                aria-selected={compute}
                tabIndex={compute ? 0 : -1}
                onClick={() => setView("compute")}
              >
                Network
              </button>
            )}
            {localTabs && (
              <button
                ref={settingsTabRef}
                type="button"
                role="tab"
                aria-selected={settings}
                tabIndex={settings ? 0 : -1}
                onClick={() => setView("settings")}
              >
                Settings
              </button>
            )}
          </div>
          {canvasView && personal && delegation && (
            <select
              className="canvas-filter"
              aria-label="Canvas conversation"
              value={canvasRun}
              onChange={(e) => focusRun(e.target.value)}
            >
              <option value="new">New delegation</option>
              <option value="all">All sessions</option>
              {delegation.runs.map((run) => (
                <option key={run.id} value={run.id}>
                  {run.state === "waiting" ? "↳ " : ""}
                  {run.title}
                </option>
              ))}
            </select>
          )}
          {canvasView && (
            <button
              type="button"
              className="canvas-clear"
              title="Take every session off this canvas"
              aria-pressed={armedClear}
              disabled={(personal ? personalModel : model).groups.length === 0}
              onBlur={() => setArmedClear(false)}
              onClick={() => {
                if (!armedClear) return setArmedClear(true);
                setArmedClear(false);
                clearCanvas();
              }}
            >
              {armedClear ? "Click again to clear" : "Clear canvas"}
            </button>
          )}
          {(loopback || embedded) && <VaultBadge />}
          {embedded && (
            <HandoffTray
              handoffs={snapshot?.handoffs ?? []}
              me={snapshot?.me}
              daemonName={snapshot?.daemonName}
              now={now}
              onReview={setReviewId}
            />
          )}
          {embedded && (
            <button
              className="mcp-expand"
              type="button"
              onClick={() => {
                setDisplayError(undefined);
                if (compactCanvas) {
                  setCanvasExpanded(false);
                  return;
                }
                if (!exitFullscreen) setCanvasExpanded(true);
                void expandBaton(exitFullscreen ? "inline" : "fullscreen").catch(
                  (error: unknown) => {
                    if (!narrow)
                      setDisplayError(
                        error instanceof Error ? error.message : "Unable to expand Baton.",
                      );
                  },
                );
              }}
            >
              {compactCanvas ? "Session list" : exitFullscreen ? "Exit fullscreen" : "Expand"}
            </button>
          )}
        </nav>
        {files ? (
          <section className="workspace-surface files-surface" aria-label="Files">
            <FilesView claims={localClaims} sessions={local} />
          </section>
        ) : compute ? (
          <section className="workspace-surface compute-surface" aria-label="Network">
            <RemoteComputePanel />
          </section>
        ) : settings ? (
          <section
            className="workspace-surface settings-surface"
            role="tabpanel"
            aria-label="Settings"
          >
            <CanvasSettings flow={flow} onFlow={setFlow} />
            <DelegationSettings
              catalog={agentSettings.catalog}
              catalogError={agentSettings.error}
            />
          </section>
        ) : (
          <section
            className="workspace-surface"
            aria-label={personal ? "My Sessions" : "Team Sessions"}
          >
            {embedded && (
              <details className="mcp-team">
                <summary>{personal ? "Local sessions" : "Shared sessions"}</summary>
                {!personal && snapshot?.teammates.length ? (
                  <p>Online · {snapshot.teammates.join(", ")}</p>
                ) : null}
                <TeamSessionList
                  sessions={personal ? local : sessions}
                  now={now}
                  onOpen={open}
                  onHandoff={(from, to) => requestHandoff({ kind: "full", sessionId: from }, to)}
                />
              </details>
            )}
            <div className="canvas-wrap">
              <Canvas
                key={`canvas-${personal ? runFilter : view}-${flow}`}
                flow={flow}
                model={personal ? personalModel : model}
                fitOnPopulate
                shareable={personal}
                now={now}
                openId={shownId}
                onOpen={open}
                onRemove={personal ? removePersonal : removeCard}
                onDomain={setDomain}
                onMove={personal ? movePersonal : moveShared}
                {...(!personal ? { onToggle: toggle } : {})}
                onDropSession={personal ? dropPersonal : drop}
                onHandoff={requestHandoff}
                notes={
                  personal && canvasRun !== "all"
                    ? notes.notes.filter((note) => note.canvas === canvasRun)
                    : notes.notes
                }
                onNoteCreate={noteCreate}
                onNoteMove={noteMove}
                onNoteText={noteText}
                {...(!personal ? { onNoteFiles: noteFiles } : {})}
                onNotePreview={setPreviewId}
                {...(personal ? { emptyMessage: "" } : {})}
              />
            </div>
            {!embedded &&
              personal &&
              delegation &&
              !(selectedRun && shownId === `santaro-orchestrator:${selectedRun.id}`) &&
              (selectedRun ? (
                <Composer key={selectedRun.id} run={selectedRun} />
              ) : (
                <Composer key="new" onStarted={focusRun} />
              ))}
            {personal && (snapshot?.usage ?? localUsage) && (
              <details className="usage-drawer">
                <summary>Santaro usage</summary>
                <SantaroUsage usage={snapshot?.usage ?? localUsage} now={now} />
              </details>
            )}
          </section>
        )}
        {previewing && (
          <NotePreview
            key={previewing.id}
            note={previewing}
            onText={(text) => updateNote(previewing.id, { text })}
            onColor={(color) => updateNote(previewing.id, { color })}
            {...(!personal
              ? { onFiles: (files: File[]) => void attachNote(previewing.id, files) }
              : {})}
            onRemoveFile={(f) =>
              updateNote(previewing.id, {
                files: previewing.files.filter(
                  (x) => !(x.sha256 === f.sha256 && x.name === f.name),
                ),
              })
            }
            onDelete={() => {
              notes.remove(previewing.id);
              setPreviewId(undefined);
            }}
            onClose={() => setPreviewId(undefined)}
          />
        )}
        {!embedded && <HandoffTray handoffs={handoffs.handoffs} me={me} now={now} />}
        {reviewId && (
          <div className="mcp-review" role="dialog" aria-modal="true" aria-label="Review handoff">
            <HandoffPage
              key={reviewId}
              id={reviewId}
              me={snapshot?.me}
              onClose={() => setReviewId(undefined)}
            />
          </div>
        )}
        {composing && (
          <HandoffDialog
            drag={composing.drag}
            from={byId.get(composing.drag.sessionId)}
            to={byId.get(composing.to)}
            onSent={(h) => {
              handoffs.added(h);
              setComposing(undefined);
            }}
            onClose={() => setComposing(undefined)}
          />
        )}
        {problem && (
          <p className="canvas-error" role="alert">
            {problem}
          </p>
        )}
        {panelId !== undefined && (
          <aside className={`panel${panelLeaving ? " is-leaving" : ""}`}>
            <PanelBoundary key={panelId} onClose={() => setOpenId(undefined)}>
              {personal && openInfo ? (
                <MySessionDetails
                  key={panelId}
                  session={openInfo}
                  actions={actions(openInfo, true)}
                  onClose={() => setOpenId(undefined)}
                />
              ) : (
                <FeedColumn
                  key={panelId}
                  store={store}
                  sessionId={panelId}
                  info={openInfo}
                  actions={embedded && openInfo ? actions(openInfo, false) : undefined}
                  live={openInfo ? isLive(openInfo.lastActivity, now) : false}
                  onClose={() => setOpenId(undefined)}
                  onDelete={async () => {
                    await deleteSession(panelId);
                    store.remove(panelId);
                    setOpenId(undefined);
                    setRefresh((r) => r + 1);
                  }}
                />
              )}
            </PanelBoundary>
          </aside>
        )}
      </div>
    </Conversations.Provider>
  );
}

function browserStorage(): Storage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}
