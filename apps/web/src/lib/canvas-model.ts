import type {
  CanvasPoint,
  CanvasPositions,
  DomainLabel,
  Handoff,
  SessionInfo,
  TouchedFile,
} from "@baton/core";

/** Session card size on the canvas, px. */
export const CARD_W = 236;
export const CARD_H = 132;
/** Space a repo group leaves around its cards: header height and padding. */
export const GROUP_HEAD = 44;
export const GROUP_PAD = 16;
/** A card joining cards of its repo lands this far (corner to corner) from one of them. */
export const SPAWN_DISTANCE = 2 * CARD_W;

type KnownDomain = Exclude<DomainLabel, "unknown">;

/**
 * Domain pairs with a distinct flow between them, upstream first: a link
 * between such sessions gets an arrow pointing downstream.
 */
export const DOMAIN_FLOWS: readonly (readonly [KnownDomain, KnownDomain])[] = [
  ["frontend", "backend"],
  ["backend", "data"],
  ["backend", "ml"],
  ["data", "ml"],
];

export type CanvasCard = {
  /** Canvas key: `session:<sessionId>`. */
  key: string;
  groupKey: string;
  session: SessionInfo;
  /** Top-left corner, in canvas coordinates. */
  position: CanvasPoint;
  /** The domain to show; undefined when it couldn't be determined (shown blank). */
  domain: { label: KnownDomain; confidence: number; manual: boolean } | undefined;
};

export type CanvasGroup = {
  /** `repo:<repoId>`, or `repo:dir:<projectPath>` outside git. */
  key: string;
  title: string;
  /** Full repoId, or the folder for sessions outside git. */
  subtitle: string;
  /** The box drawn around the group's cards. */
  position: CanvasPoint;
  width: number;
  height: number;
  cards: CanvasCard[];
};

export type LinkLevel = "none" | "file" | "lines";

export type CanvasLink = {
  key: string;
  /** The upstream card when the link has a direction. */
  source: string;
  target: string;
  label: string;
  /** Files both sessions wrote (repo-relative). */
  shared: string[];
  /** `lines`: some shared file's written line ranges overlap; `file`: only files in common. */
  level: LinkLevel;
  /** The two domains form a flow (see `DOMAIN_FLOWS`), from source to target. */
  directed: boolean;
  santaro?: true;
};

export type CanvasModel = { groups: CanvasGroup[]; links: CanvasLink[] };

type CanvasOptions = {
  personal?: boolean;
  handoffs?: readonly Pick<Handoff, "from" | "to" | "status">[];
};

export const cardKey = (sessionId: string) => `session:${sessionId}`;

/**
 * The canvas: every session with a saved position, as a card where it was put,
 * grouped by repo, each group's cards linked to one another. A session appears
 * at most once, however many times it's listed.
 */
export function buildCanvas(
  sessions: readonly SessionInfo[],
  positions: CanvasPositions,
  options: CanvasOptions = {},
): CanvasModel {
  const groups = new Map<string, { title: string; subtitle: string; cards: CanvasCard[] }>();
  for (const session of dedupe(sessions)) {
    const key = cardKey(session.sessionId);
    const position = positions[key];
    if (!position) continue;
    const gk = groupKey(session);
    let g = groups.get(gk);
    if (!g) {
      g = { ...groupTitle(session), cards: [] };
      groups.set(gk, g);
    }
    g.cards.push({ key, groupKey: gk, session, position, domain: cardDomain(session) });
  }
  const out: CanvasGroup[] = [];
  for (const [key, g] of groups) {
    g.cards.sort((a, b) => a.key.localeCompare(b.key));
    out.push({ key, title: g.title, subtitle: g.subtitle, cards: g.cards, ...groupBox(g.cards) });
  }
  const links = out.flatMap((group) => linksIn(group.cards));
  const cards = out.flatMap((group) => group.cards);
  return { groups: out, links: [...links, ...santaroLinks(cards, options)] };
}

/** The box around a group's cards, leaving room for the header. */
export function groupBox(
  cards: readonly Pick<CanvasCard, "position">[],
): Pick<CanvasGroup, "position" | "width" | "height"> {
  const xs = cards.map((c) => c.position.x);
  const ys = cards.map((c) => c.position.y);
  const x = Math.min(...xs) - GROUP_PAD;
  const y = Math.min(...ys) - GROUP_HEAD;
  return {
    position: { x, y },
    width: Math.max(...xs) + CARD_W + GROUP_PAD - x,
    height: Math.max(...ys) + CARD_H + GROUP_PAD - y,
  };
}

/**
 * Where a session dropped at `drop` (canvas coordinates) goes. The card is
 * centred where it's dropped, unless its repo already has cards on the
 * canvas: then it lands `SPAWN_DISTANCE` from the one nearest the drop, in a
 * random direction that doesn't cover another card. `random` returns [0, 1).
 */
export function placeDrop(
  session: SessionInfo,
  drop: CanvasPoint,
  model: CanvasModel,
  random: () => number = Math.random,
): CanvasPoint {
  const key = cardKey(session.sessionId);
  const others = model.groups.flatMap((g) => g.cards).filter((c) => c.key !== key);
  const siblings = others.filter((c) => c.groupKey === groupKey(session));
  const centred = { x: drop.x - CARD_W / 2, y: drop.y - CARD_H / 2 };
  const neighbours = siblings.length
    ? siblings
    : others.filter((card) => overlaps(card.position, centred));
  const [first, ...rest] = neighbours;
  if (!first) return round(centred);

  const distance = (c: CanvasCard) =>
    Math.hypot(c.position.x - centred.x, c.position.y - centred.y);
  const anchor = rest.reduce((best, c) => (distance(c) < distance(best) ? c : best), first);
  let spot = centred;
  for (let attempt = 0; attempt < 24; attempt++) {
    const angle = random() * 2 * Math.PI;
    spot = {
      x: anchor.position.x + Math.cos(angle) * SPAWN_DISTANCE,
      y: anchor.position.y + Math.sin(angle) * SPAWN_DISTANCE,
    };
    if (!others.some((c) => overlaps(c.position, spot))) break;
  }
  if (!others.some((card) => overlaps(card.position, spot))) return round(spot);
  const rightmost = Math.max(centred.x, ...others.map((card) => card.position.x));
  return round({ x: rightmost + CARD_W + 48, y: anchor.position.y });
}

const round = (p: CanvasPoint): CanvasPoint => ({ x: Math.round(p.x), y: Math.round(p.y) });

/** Cards with these top-left corners would overlap (with some breathing room). */
const overlaps = (a: CanvasPoint, b: CanvasPoint) =>
  Math.abs(a.x - b.x) < CARD_W + 24 && Math.abs(a.y - b.y) < CARD_H + 24;

/** One entry per sessionId: the most recently active. */
export function dedupe(sessions: readonly SessionInfo[]): SessionInfo[] {
  const byId = new Map<string, SessionInfo>();
  for (const s of sessions) {
    const prev = byId.get(s.sessionId);
    if (!prev || s.lastActivity > prev.lastActivity) byId.set(s.sessionId, s);
  }
  return [...byId.values()];
}

function projectKey(s: SessionInfo): string {
  return s.repo?.repoId ? `repo:${s.repo.repoId}` : `repo:dir:${s.projectPath}`;
}

export function isSantaro(s: SessionInfo): boolean {
  return s.santaro !== undefined || s.sessionId.startsWith("santaro:");
}

export function groupKey(s: SessionInfo): string {
  const project = projectKey(s);
  if (!isSantaro(s)) return project;
  const promptId =
    s.santaro?.role === "prompt"
      ? s.sessionId
      : s.santaro?.parentSessionId?.startsWith("santaro-prompt:")
        ? s.santaro.parentSessionId
        : undefined;
  if (promptId) return `${project}:santaro:conversation:${promptId}`;
  const suffix = s.santaro?.role === "orchestrator" ? "orchestrator" : `model:${s.agent}`;
  return `${project}:santaro:${suffix}`;
}

const SANTARO_MODELS = {
  "claude-code": "Claude",
  codex: "Codex",
  agy: "agy",
  cursor: "Cursor",
  local: "Local model",
};

export function groupTitle(s: SessionInfo): { title: string; subtitle: string } {
  const project = projectTitle(s);
  if (!isSantaro(s)) return project;
  const label =
    s.santaro?.role === "prompt"
      ? "Prompt"
      : s.santaro?.role === "orchestrator"
        ? "Orchestrator"
        : SANTARO_MODELS[s.agent];
  return { title: `${project.title || "Santaro"} · ${label}`, subtitle: project.subtitle };
}

/** Staggered, deterministic placement leaves room for cards, labels, and links. */
export function personalLayout(sessions: readonly SessionInfo[]): CanvasPositions {
  const positions: CanvasPositions = {};
  const groups = new Map<string, SessionInfo[]>();
  for (const session of dedupe(sessions)) {
    const key = groupKey(session);
    const cards = groups.get(key) ?? [];
    cards.push(session);
    groups.set(key, cards);
  }
  const columns = [1, 0, 2] as const;
  const nextY = [135, 75, 155];
  const widths = [CARD_W, CARD_W, CARD_W];
  const ordered = [...groups].sort(([left, a], [right, b]) => {
    const isParent = (cards: readonly SessionInfo[]) =>
      cards.some(
        (card) => card.santaro?.role === "prompt" || card.santaro?.role === "orchestrator",
      );
    return Number(isParent(b)) - Number(isParent(a)) || left.localeCompare(right);
  });
  const clusters = ordered.map(([, cards], index) => ({
    cards,
    column: columns[index % columns.length] ?? 1,
  }));
  for (const { cards, column } of clusters) {
    if (cards.length > 1 && !cards.some((card) => card.santaro?.role === "prompt"))
      widths[column] = CARD_W * 2 + 72;
  }
  const nextX = [
    72,
    72 + (widths[0] ?? CARD_W) + 104,
    280 + (widths[0] ?? CARD_W) + (widths[1] ?? CARD_W),
  ];
  for (const { cards, column } of clusters) {
    const top = nextY[column] ?? 85;
    if (cards.some((card) => card.santaro?.role === "prompt")) {
      cards.sort(
        (a, b) => Number(b.santaro?.role === "prompt") - Number(a.santaro?.role === "prompt"),
      );
      for (const [index, session] of cards.entries()) {
        positions[cardKey(session.sessionId)] = {
          x: nextX[column] ?? 72,
          y: top + index * (CARD_H + 72),
        };
      }
      nextY[column] = top + cards.length * (CARD_H + 72) + 76;
      continue;
    }
    cards.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
    for (const [index, session] of cards.entries()) {
      const jitter = [...session.sessionId].reduce((sum, char) => sum + char.charCodeAt(0), 0) % 30;
      positions[cardKey(session.sessionId)] = {
        x: (nextX[column] ?? 72) + (index % 2) * (CARD_W + 72) + jitter,
        y: top + Math.floor(index / 2) * (CARD_H + 72) + jitter,
      };
    }
    nextY[column] = top + Math.ceil(cards.length / 2) * (CARD_H + 72) + 76;
  }
  return positions;
}

/** `github.com/org/app` → `app`; a root-commit id → the repo folder's name. */
export function projectTitle(s: SessionInfo): { title: string; subtitle: string } {
  const id = s.repo?.repoId;
  if (!id) return { title: lastSegment(s.projectPath) || s.projectName, subtitle: s.projectPath };
  if (/^[0-9a-f]{7,64}$/.test(id)) {
    const root = repoRootOf(s.projectPath, s.repo?.relativeCwd ?? "");
    return { title: lastSegment(root) || s.projectName, subtitle: `root ${id.slice(0, 10)}` };
  }
  return { title: lastSegment(id) || id, subtitle: id };
}

/** What a card shows for the domain: nothing when it's unknown. */
export function cardDomain(s: SessionInfo): CanvasCard["domain"] {
  const d = s.domain;
  if (!d || d.label === "unknown") return undefined;
  return { label: d.label, confidence: d.confidence, manual: d.source === "override" };
}

/** Which way work flows between two domains, if it clearly does. */
export function flowBetween(
  a: DomainLabel | undefined,
  b: DomainLabel | undefined,
): "forward" | "backward" | undefined {
  for (const [up, down] of DOMAIN_FLOWS) {
    if (a === up && b === down) return "forward";
    if (a === down && b === up) return "backward";
  }
  return undefined;
}

/** Every pair of cards in a group. */
function linksIn(cards: readonly CanvasCard[]): CanvasLink[] {
  const links: CanvasLink[] = [];
  for (let i = 0; i < cards.length; i++) {
    for (let j = i + 1; j < cards.length; j++) {
      const a = cards[i];
      const b = cards[j];
      if (a && b && !(isSantaro(a.session) && isSantaro(b.session))) links.push(link(a, b));
    }
  }
  return links;
}

/** Links between Santaro runs, and from a run to the chat that orchestrated it. */
function santaroLinks(all: readonly CanvasCard[], options: CanvasOptions): CanvasLink[] {
  const byId = new Map(all.map((card) => [card.session.sessionId, card]));
  const cards = all.filter((card) => isSantaro(card.session));
  const runById = new Map(cards.map((card) => [card.session.sessionId, card]));
  const links = new Map<string, CanvasLink>();
  const add = (
    source: CanvasCard,
    target: CanvasCard,
    label: string,
    directed: boolean,
    shared: string[] = [],
  ) => {
    if (source === target) return;
    const key = [source.key, target.key].sort().join("|");
    if (links.has(key)) return;
    links.set(key, {
      key,
      source: source.key,
      target: target.key,
      label,
      directed,
      shared,
      level: "none",
      santaro: true,
    });
  };
  for (const card of cards) {
    const parentId = card.session.santaro?.parentSessionId ?? "";
    // An orchestrator that used its own chat's session id as baton.orchestrator_id is that chat.
    const parent =
      byId.get(parentId.replace(/^santaro-orchestrator:/, "")) ?? runById.get(parentId);
    // The arrow already says the orchestrator handed the work down; a label would repeat it.
    const verifying = card.session.agent === "local";
    for (const id of card.session.santaro?.dependencies ?? []) {
      const dependency = runById.get(id);
      if (dependency) add(dependency, card, verifying ? "Verifies" : "Depends on", true);
    }
    if (parent) add(parent, card, "", true);
  }
  for (const handoff of options.handoffs ?? []) {
    if (handoff.status !== "accepted" || !handoff.from.sessionId || !handoff.to.sessionId) continue;
    const from = runById.get(handoff.from.sessionId);
    const to = runById.get(handoff.to.sessionId);
    if (from && to) add(from, to, "Handoff", true);
  }
  const writers = new Map<string, CanvasCard[]>();
  for (const card of cards) {
    if (!card.session.files?.length) continue;
    const project = projectKey(card.session);
    const peers = writers.get(project) ?? [];
    peers.push(card);
    writers.set(project, peers);
  }
  for (const peers of writers.values()) {
    for (const [index, a] of peers.entries()) {
      for (const b of peers.slice(index + 1)) {
        const { shared } = compareFiles(a.session.files ?? [], b.session.files ?? []);
        if (shared.length)
          add(a, b, `${shared.length} shared file${shared.length === 1 ? "" : "s"}`, false, shared);
      }
    }
  }
  // No catch-all links between unrelated runs: only real relationships are drawn.
  return [...links.values()];
}

function link(x: CanvasCard, y: CanvasCard): CanvasLink {
  const flow = flowBetween(x.domain?.label, y.domain?.label);
  const [a, b] = flow === "backward" ? [y, x] : [x, y];
  const { shared, level } = compareFiles(a.session.files ?? [], b.session.files ?? []);
  const arrow = flow ? "→" : "↔";
  const branches = `${a.session.repo?.branch ?? "?"} ${arrow} ${b.session.repo?.branch ?? "?"}`;
  const files = `${shared.length} shared file${shared.length === 1 ? "" : "s"}`;
  return {
    key: `${x.key}|${y.key}`,
    source: a.key,
    target: b.key,
    label: `${branches} · ${files}`,
    shared,
    level,
    directed: flow !== undefined,
  };
}

/** Files two sessions both wrote, and whether any of their written lines overlap. */
export function compareFiles(
  a: readonly TouchedFile[],
  b: readonly TouchedFile[],
): { shared: string[]; level: LinkLevel } {
  const other = new Map(b.map((f) => [normalizePath(f.path), f]));
  const shared: string[] = [];
  let lines = false;
  for (const f of a) {
    const g = other.get(normalizePath(f.path));
    if (!g) continue;
    shared.push(f.path);
    if (!lines && rangesOverlap(f.ranges, g.ranges)) lines = true;
  }
  shared.sort();
  return { shared, level: lines ? "lines" : shared.length > 0 ? "file" : "none" };
}

export function rangesOverlap(
  a: readonly (readonly [number, number])[],
  b: readonly (readonly [number, number])[],
): boolean {
  return a.some(([a1, a2]) => b.some(([b1, b2]) => a1 <= b2 && b1 <= a2));
}

/** Windows paths compare case-insensitively with `/` separators. */
function normalizePath(p: string): string {
  const s = p.replace(/\\/g, "/");
  return /^[a-z]:\//i.test(s) ? s.toLowerCase() : s;
}

function lastSegment(p: string): string {
  return (
    p
      .split(/[\\/]+/)
      .filter((s) => s !== "")
      .at(-1) ?? ""
  );
}

function repoRootOf(projectPath: string, relativeCwd: string): string {
  if (!relativeCwd) return projectPath;
  const depth = relativeCwd.split("/").length;
  const parts = projectPath.split(/[\\/]+/);
  return parts.slice(0, Math.max(1, parts.length - depth)).join("/");
}
