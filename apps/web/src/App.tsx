import type { CanvasPoint, CanvasPositions, DomainLabel, MeResponse } from "@baton/core";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { ConnectionBadge } from "./components/ConnectionBadge.js";
import { Canvas } from "./components/canvas/Canvas.js";
import { NotePreview } from "./components/canvas/NotePreview.js";
import { FeedColumn } from "./components/feed/FeedColumn.js";
import { HandoffDialog } from "./components/handoff/HandoffDialog.js";
import { HandoffTray } from "./components/handoff/HandoffTray.js";
import { SessionActions, TeamSessionList } from "./components/McpSessionActions.js";
import { MySessionDetails } from "./components/MySessions.js";
import { SantaroUsage } from "./components/SantaroUsage.js";
import { Sidebar } from "./components/Sidebar.js";
import { useCanvasPositions } from "./hooks/useCanvasPositions.js";
import { useConnection } from "./hooks/useConnection.js";
import { useHandoffs } from "./hooks/useHandoffs.js";
import { publishLocalSession, useLocalSessions, useLocalUsage } from "./hooks/useLocalSessions.js";
import { useNotes } from "./hooks/useNotes.js";
import { useNow } from "./hooks/useNow.js";
import { useSessions } from "./hooks/useSessions.js";
import { useStoreSessionIds } from "./hooks/useStore.js";
import { saveDomain } from "./lib/canvas-api.js";
import {
  buildCanvas,
  cardKey,
  dedupe,
  isSantaro,
  personalLayout,
  placeDrop,
} from "./lib/canvas-model.js";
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
import { deleteSession } from "./lib/sessions.js";
import { isLive } from "./lib/time.js";
import { HandoffPage } from "./pages/HandoffPage.js";

export function App({ me }: { me: MeResponse | undefined }) {
  // Batch store notifications: a replay of thousands of events renders once per frame.
  const [store] = useState(() => new EventStore({ schedule: (flush) => setTimeout(flush, 16) }));
  const snapshot = useSyncExternalStore(subscribeMcp, mcpSnapshot);
  const displayMode = useSyncExternalStore(subscribeMcp, mcpDisplayMode);
  const narrow = useSyncExternalStore(subscribeMcpWidth, mcpNarrow);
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
  // One entry per session, newest activity first.
  const sessions = useMemo(
    () => dedupe(visibleSessions).sort((a, b) => b.lastActivity.localeCompare(a.lastActivity)),
    [visibleSessions],
  );
  const [openId, setOpenId] = useState<string | undefined>(undefined);

  const localPoll = useLocalSessions();
  const local = snapshot?.localSessions ?? localPoll;
  const sidebar = useMemo(() => dedupe([...sessions, ...local]), [sessions, local]);
  const byId = useMemo(() => new Map(sidebar.map((s) => [s.sessionId, s])), [sidebar]);
  const [view, setView] = useState<"team" | "mine">(embedded ? "mine" : "team");
  const personal = view === "mine";
  const [positions, setPositions] = useState<CanvasPositions>({});
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  const [placed, setPlaced] = useState<ReadonlySet<string>>(() => new Set());
  const localUsage = useLocalUsage(personal && !embedded);
  const notes = personal ? personalNotes : teamNotes;
  const canvasHandoffs = snapshot?.handoffs ?? handoffs.handoffs;
  const personalSessions = useMemo(
    () =>
      local.filter(
        (session) =>
          !hidden.has(session.sessionId) && (isSantaro(session) || placed.has(session.sessionId)),
      ),
    [hidden, local, placed],
  );
  const [publishError, setPublishError] = useState<string>();
  const [composing, setComposing] = useState<{ drag: HandoffDrag; to: string }>();

  // The canvas is shared: a session is on it when the team has placed it.
  const model = useMemo(
    () => buildCanvas(sessions, canvas.positions, { handoffs: canvasHandoffs }),
    [sessions, canvas.positions, canvasHandoffs],
  );
  const onCanvas = useMemo(
    () => model.groups.flatMap((g) => g.cards.map((c) => c.session.sessionId)),
    [model],
  );

  const personalModel = useMemo(
    () =>
      buildCanvas(
        personalSessions,
        { ...personalLayout(personalSessions), ...positions },
        {
          personal: true,
          handoffs: canvasHandoffs,
        },
      ),
    [personalSessions, positions, canvasHandoffs],
  );
  const localIds = useMemo(() => new Set(local.map((session) => session.sessionId)), [local]);
  const movePersonal = useCallback((moved: CanvasPositions) => {
    setPositions((current) => ({ ...current, ...moved }));
  }, []);
  const dropPersonal = useCallback(
    (id: string, point: CanvasPoint) => {
      if (!localIds.has(id)) return;
      setHidden((current) => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
      setPlaced((current) => new Set(current).add(id));
      setPositions((current) => ({ ...current, [cardKey(id)]: point }));
    },
    [localIds],
  );
  const removePersonal = useCallback((id: string) => {
    setHidden((current) => new Set(current).add(id));
    setOpenId((current) => (current === id ? undefined : current));
  }, []);

  const { move, remove } = canvas;
  const drop = useCallback(
    (id: string, point: CanvasPoint, target?: string) => {
      const session = byId.get(id);
      if (!session) return;
      const p = placeDrop(session, point, model);
      const handoff = () => {
        if (target && target !== id)
          setComposing({ drag: { kind: "full", sessionId: id }, to: target });
      };
      if (sessions.some((item) => item.sessionId === id)) {
        move({ [cardKey(id)]: p });
        handoff();
      } else {
        void publishLocalSession(id, p).then(
          () => {
            setPublishError(undefined);
            setRefresh((value) => value + 1);
            handoff();
          },
          (error: Error) => setPublishError(error.message),
        );
      }
    },
    [byId, model, move, sessions],
  );
  const open = useCallback((id: string) => setOpenId((cur) => (cur === id ? undefined : id)), []);
  const removeCard = useCallback(
    (id: string) => {
      remove([cardKey(id)]);
      setOpenId((cur) => (cur === id ? undefined : cur));
    },
    [remove],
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
        ...(author ? { author } : {}),
      }).then((note) => {
        if (!personal && note && files && files.length > 0) void attachNote(note.id, files);
      });
    },
    [createNote, attachNote, personal],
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

  // A card taken off the canvas closes its panel.
  const shownId =
    openId !== undefined &&
    (personal ? localIds.has(openId) : embedded ? teamContains(openId) : onCanvas.includes(openId))
      ? openId
      : undefined;
  const openInfo =
    shownId === undefined
      ? undefined
      : personal
        ? local.find((session) => session.sessionId === shownId)
        : byId.get(shownId);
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
  return (
    <div
      className={`app${shownId ? " has-panel" : ""}${embedded ? " mcp-app" : ""}${compactCanvas ? " mcp-canvas-expanded" : ""}`}
    >
      {embedded && (
        <header className="mcp-header">
          <strong>Baton</strong>
          <ConnectionBadge state={connection.state} now={now} onRetry={connection.retryNow} />
          <HandoffTray
            handoffs={snapshot?.handoffs ?? []}
            me={snapshot?.me}
            daemonName={snapshot?.daemonName}
            now={now}
            onReview={setReviewId}
          />
          <button
            type="button"
            onClick={() => {
              setDisplayError(undefined);
              if (compactCanvas) {
                setCanvasExpanded(false);
                return;
              }
              if (!exitFullscreen) setCanvasExpanded(true);
              void expandBaton(exitFullscreen ? "inline" : "fullscreen").catch((error: unknown) => {
                if (!narrow)
                  setDisplayError(
                    error instanceof Error ? error.message : "Unable to expand Baton.",
                  );
              });
            }}
          >
            {compactCanvas ? "Session list" : exitFullscreen ? "Exit fullscreen" : "Expand"}
          </button>
        </header>
      )}
      <Sidebar
        sessions={sidebar}
        error={error}
        loaded={loaded}
        onCanvas={onCanvas}
        now={now}
        connection={connection.state}
        onRetry={connection.retryNow}
      />
      <nav className="workspace-tabs" aria-label="Session views">
        <button type="button" aria-pressed={view === "mine"} onClick={() => setView("mine")}>
          My Sessions
        </button>
        <button
          type="button"
          aria-pressed={view === "team"}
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
      </nav>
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
        <Canvas
          key={view}
          model={personal ? personalModel : model}
          fitOnPopulate
          shareable={personal}
          now={now}
          openId={shownId}
          onOpen={open}
          onRemove={personal ? removePersonal : removeCard}
          onDomain={setDomain}
          onMove={personal ? movePersonal : move}
          onDropSession={personal ? dropPersonal : drop}
          onHandoff={requestHandoff}
          notes={notes.notes}
          onNoteCreate={noteCreate}
          onNoteMove={noteMove}
          onNoteText={noteText}
          {...(!personal ? { onNoteFiles: noteFiles } : {})}
          onNotePreview={setPreviewId}
          {...(personal
            ? { emptyMessage: "Start a delegated Santaro run or drag a local session here." }
            : {})}
        />
        {personal && <SantaroUsage usage={snapshot?.usage ?? localUsage} now={now} />}
      </section>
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
              files: previewing.files.filter((x) => !(x.sha256 === f.sha256 && x.name === f.name)),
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
      {shownId !== undefined && (
        <aside className="panel">
          {personal && openInfo ? (
            <MySessionDetails
              key={shownId}
              session={openInfo}
              actions={actions(openInfo, true)}
              onClose={() => setOpenId(undefined)}
            />
          ) : (
            <FeedColumn
              key={shownId}
              store={store}
              sessionId={shownId}
              info={openInfo}
              actions={embedded && openInfo ? actions(openInfo, false) : undefined}
              live={openInfo ? isLive(openInfo.lastActivity, now) : false}
              onClose={() => setOpenId(undefined)}
              onDelete={async () => {
                await deleteSession(shownId);
                store.remove(shownId);
                setOpenId(undefined);
                setRefresh((r) => r + 1);
              }}
            />
          )}
        </aside>
      )}
    </div>
  );
}

function browserStorage(): Storage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}
