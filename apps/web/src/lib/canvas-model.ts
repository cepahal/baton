import type {
  CanvasPoint,
  CanvasPositions,
  DomainLabel,
  Handoff,
  SessionInfo,
  TouchedFile,
} from "@baton/core";
import { headFinder } from "./delegation-family.js";
import { alongOf, DEFAULT_FLOW, type FlowDirection, flowPoint } from "./flow.js";

export const CARD_W = 236;
export const CARD_H = 132;
export const GROUP_HEAD = 44;
export const GROUP_PAD = 16;
export const SPAWN_DISTANCE = 2 * CARD_W;

type KnownDomain = Exclude<DomainLabel, "unknown">;

export const DOMAIN_FLOWS: readonly (readonly [KnownDomain, KnownDomain])[] = [
  ["frontend", "backend"],
  ["backend", "data"],
  ["backend", "ml"],
  ["data", "ml"],
];

export type CanvasCard = {
  key: string;
  groupKey: string;
  session: SessionInfo;
  position: CanvasPoint;
  domain: { label: KnownDomain; confidence: number; manual: boolean } | undefined;
  attached?: { count: number; expanded: boolean };
};

export type CanvasGroup = {
  key: string;
  title: string;
  subtitle: string;
  position: CanvasPoint;
  width: number;
  height: number;
  cards: CanvasCard[];
};

export type LinkLevel = "none" | "file" | "lines";

export type CanvasLink = {
  key: string;
  source: string;
  target: string;
  label: string;
  shared: string[];
  level: LinkLevel;
  directed: boolean;
  santaro?: true;
};

export type CanvasModel = { groups: CanvasGroup[]; links: CanvasLink[] };

type CanvasOptions = {
  personal?: boolean;
  handoffs?: readonly Pick<Handoff, "from" | "to" | "status">[];
  expanded?: ReadonlySet<string>;
};

export const cardKey = (sessionId: string) => `session:${sessionId}`;

export function buildCanvas(
  sessions: readonly SessionInfo[],
  positions: CanvasPositions,
  options: CanvasOptions = {},
): CanvasModel {
  const groups = new Map<string, { title: string; subtitle: string; cards: CanvasCard[] }>();
  const byTask = options.personal || options.expanded !== undefined;
  const keyOf = byTask ? taskKeys(dedupe(sessions)) : groupKey;
  const titleOf = byTask ? taskTitle : groupTitle;
  const { shown, attached } = collapse(
    dedupe(sessions).filter((session) => positions[cardKey(session.sessionId)]),
    options.expanded,
  );
  for (const session of shown) {
    const key = cardKey(session.sessionId);
    const position = positions[key];
    if (!position) continue;
    const gk = keyOf(session);
    let g = groups.get(gk);
    if (!g) {
      g = { ...titleOf(session), cards: [] };
      groups.set(gk, g);
    } else if (leadsTask(session) || !isSantaro(session)) {
      g.title = titleOf(session).title;
    }
    const folded = attached.get(session.sessionId);
    g.cards.push({
      key,
      groupKey: gk,
      session,
      position,
      domain: cardDomain(session),
      ...(folded ? { attached: folded } : {}),
    });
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

function collapse(sessions: SessionInfo[], expanded: ReadonlySet<string> | undefined) {
  const attached = new Map<string, NonNullable<CanvasCard["attached"]>>();
  if (!expanded) return { shown: sessions, attached };
  const headOf = headFinder(sessions);
  const shown = sessions.filter((session) => {
    const head = headOf(session).sessionId;
    if (head === session.sessionId) return true;
    const open = expanded.has(head);
    attached.set(head, { count: (attached.get(head)?.count ?? 0) + 1, expanded: open });
    return open;
  });
  return { shown, attached };
}

export function familyLayout(
  family: readonly SessionInfo[],
  head: CanvasPoint,
  flow: FlowDirection = DEFAULT_FLOW,
): CanvasPositions {
  const [first] = family;
  if (!first) return {};
  const laid = personalLayout(family, {}, new Set(), flow);
  const origin = laid[cardKey(first.sessionId)] ?? head;
  return Object.fromEntries(
    Object.entries(laid).map(([key, spot]) => [
      key,
      { x: head.x + spot.x - origin.x, y: head.y + spot.y - origin.y },
    ]),
  );
}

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

const overlaps = (a: CanvasPoint, b: CanvasPoint) =>
  Math.abs(a.x - b.x) < CARD_W + 24 && Math.abs(a.y - b.y) < CARD_H + 24;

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

function leadsTask(s: SessionInfo): boolean {
  return s.santaro?.role === "prompt" || s.santaro?.role === "orchestrator";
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

const taskName = (ref: string) => ref.replace(/^santaro-(prompt|orchestrator):/, "");

export function taskKeys(sessions: readonly SessionInfo[]): (session: SessionInfo) => string {
  const byId = new Map(sessions.map((session) => [session.sessionId, session]));
  const root = (session: SessionInfo): string => {
    const seen = new Set<string>();
    let current = session;
    while (!seen.has(current.sessionId)) {
      seen.add(current.sessionId);
      const ref = current.santaro?.parentSessionId;
      if (!ref) break;
      const parent = byId.get(ref) ?? byId.get(taskName(ref));
      if (!parent) return taskName(ref);
      current = parent;
    }
    return taskName(current.sessionId);
  };
  const delegated = new Set(sessions.filter(isSantaro).map(root));
  return (session) =>
    isSantaro(session) || delegated.has(session.sessionId)
      ? `santaro:task:${root(session)}`
      : projectKey(session);
}

export function taskTitle(s: SessionInfo): { title: string; subtitle: string } {
  const project = projectTitle(s);
  if (!isSantaro(s)) return project;
  const task = (leadsTask(s) ? s.santaro?.title : undefined) ?? "Delegated task";
  const short = task.length > 48 ? `${task.slice(0, 47)}…` : task;
  return { title: `${project.title || "Santaro"} · ${short}`, subtitle: project.subtitle };
}

export const PITCH: Record<FlowDirection, { along: number; across: number }> = {
  "top-to-bottom": { along: CARD_H + 72, across: CARD_W + 56 },
  "left-to-right": { along: CARD_W + 96, across: CARD_H + 40 },
};
const cellOf = (flow: FlowDirection) => flowPoint(flow, PITCH[flow].along, PITCH[flow].across);
const PER_LEVEL = 8;
const SHELF_COLUMNS = 8;
const CLEAR_X = 40;
const CLEAR_Y = GROUP_HEAD + GROUP_PAD + 8;
const REACH = 8;
const LEFT = 72;
const TOP = 75;

type Slot = { card: SessionInfo; column: number };
type Span = { left: number; top: number; right: number; bottom: number };

function feeders(session: SessionInfo, block: ReadonlyMap<string, SessionInfo>): string[] {
  const parent = session.santaro?.parentSessionId ?? "";
  const ids = [
    block.has(parent) ? parent : parent.replace(/^santaro-orchestrator:/, ""),
    ...(session.santaro?.dependencies ?? []),
  ];
  return ids.filter((id) => id !== session.sessionId && block.has(id));
}

function leans(session: SessionInfo, block: ReadonlyMap<string, SessionInfo>): string[] {
  const needed = (session.santaro?.dependencies ?? []).filter(
    (id) => id !== session.sessionId && block.has(id),
  );
  return needed.length > 0 ? needed : feeders(session, block);
}

function chainHead(card: SessionInfo, block: ReadonlyMap<string, SessionInfo>): string {
  const seen = new Set<string>();
  let current = card;
  while (!seen.has(current.sessionId)) {
    seen.add(current.sessionId);
    const [above, ...others] = leans(current, block);
    if (above === undefined || others.length > 0) break;
    const tied = current.santaro?.dependencies?.includes(above) === true;
    const sole = [...block.values()].every(
      (other) => other === current || !leans(other, block).includes(above),
    );
    if (!tied && !sole) break;
    current = block.get(above) as SessionInfo;
  }
  return current.sessionId;
}

function nudge(seed: string, reach: number): number {
  let hash = 2166136261;
  for (const char of seed) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0;
  return (hash ^ (hash >>> 15)) % (reach + 1);
}

const sway = (seed: string): CanvasPoint => ({
  x: nudge(`across ${seed}`, 28) - 14,
  y: nudge(`down ${seed}`, 26),
});

function levelsOf(cards: readonly SessionInfo[]) {
  const block = new Map(cards.map((card) => [card.sessionId, card]));
  const depths = new Map<string, number>();
  const depth = (card: SessionInfo, seen: ReadonlySet<string>): number => {
    const known = depths.get(card.sessionId);
    if (known !== undefined) return known;
    const above = feeders(card, block).filter((id) => !seen.has(id));
    const next = new Set([...seen, card.sessionId]);
    const value = above.reduce(
      (deepest, id) => Math.max(deepest, 1 + depth(block.get(id) as SessionInfo, next)),
      0,
    );
    depths.set(card.sessionId, value);
    return value;
  };
  const levels: SessionInfo[][] = [];
  for (const card of cards) {
    const level = depth(card, new Set());
    levels[level] ??= [];
    levels[level].push(card);
  }
  return { block, levels: levels.filter(Boolean) };
}

function tiers(cards: readonly SessionInfo[]): Slot[][] {
  const { block, levels } = levelsOf(cards);
  const column = new Map<string, number>();
  const mean = (ids: readonly string[]) =>
    ids.reduce((sum, id) => sum + (column.get(id) ?? 0), 0) / Math.max(1, ids.length);
  const rows: Slot[][] = [];
  for (const level of levels) {
    const wanted = (card: SessionInfo) => mean(leans(card, block));
    level.sort((a, b) => wanted(a) - wanted(b) || a.sessionId.localeCompare(b.sessionId));
    let next = 0;
    for (const [index, card] of level.entries()) {
      const wraps = level.length > PER_LEVEL;
      const at = wraps ? index % PER_LEVEL : Math.max(next, Math.round(wanted(card)));
      column.set(card.sessionId, at);
      next = at + 1;
    }
    for (let index = 0; index < level.length; index += PER_LEVEL) {
      rows.push(
        level
          .slice(index, index + PER_LEVEL)
          .map((card) => ({ card, column: column.get(card.sessionId) ?? 0 })),
      );
    }
  }
  for (const row of rows.slice(0, -1).reverse()) {
    const [only] = row;
    if (!only || row.length > 1) continue;
    const below = cards
      .filter((card) => leans(card, block).includes(only.card.sessionId))
      .map((card) => card.sessionId);
    if (below.length === 0) continue;
    only.column = mean(below);
    column.set(only.card.sessionId, only.column);
  }
  return rows;
}

const span = (spots: readonly CanvasPoint[]): Span => ({
  left: Math.min(...spots.map((spot) => spot.x)),
  top: Math.min(...spots.map((spot) => spot.y)),
  right: Math.max(...spots.map((spot) => spot.x)) + CARD_W,
  bottom: Math.max(...spots.map((spot) => spot.y)) + CARD_H,
});

const touches = (a: Span, b: Span) =>
  a.left < b.right + CLEAR_X &&
  a.right + CLEAR_X > b.left &&
  a.top < b.bottom + CLEAR_Y &&
  a.bottom + CLEAR_Y > b.top;

const NEARBY = [0, 1, 2]
  .flatMap((down) =>
    Array.from({ length: REACH * 2 + 1 }, (_, index) => ({ across: index - REACH, down })),
  )
  .sort(
    (a, b) =>
      Math.abs(a.across) + a.down * 1.5 - (Math.abs(b.across) + b.down * 1.5) ||
      b.across - a.across,
  );

function roomFor(
  wanted: CanvasPoint,
  mine: readonly CanvasPoint[],
  others: readonly Span[],
  flow: FlowDirection,
): CanvasPoint | undefined {
  const boxedIn = others.some((other) => touches(span(mine), other));
  for (const { across, down } of NEARBY) {
    const step = flowPoint(flow, down * PITCH[flow].along, across * PITCH[flow].across);
    const spot = { x: wanted.x + step.x, y: wanted.y + step.y };
    if (mine.some((own) => overlaps(own, spot))) continue;
    const grown = boxedIn ? span([spot]) : span([...mine, spot]);
    if (!others.some((other) => touches(grown, other))) return spot;
  }
  return undefined;
}

function scattered(spots: readonly CanvasPoint[], cell: CanvasPoint): boolean {
  const [first, ...rest] = spots;
  if (!first) return false;
  const reached = [first];
  let apart = rest;
  for (let index = 0; index < reached.length; index++) {
    const from = reached[index] as CanvasPoint;
    const near = (spot: CanvasPoint) =>
      Math.abs(spot.x - from.x) <= 2 * cell.x && Math.abs(spot.y - from.y) <= 2 * cell.y;
    reached.push(...apart.filter(near));
    apart = apart.filter((spot) => !near(spot));
  }
  return apart.length > 0;
}

function freeSpot(
  width: number,
  height: number,
  shelf: number,
  taken: readonly Span[],
  offset: CanvasPoint,
  cell: CanvasPoint,
): CanvasPoint {
  const left = LEFT + offset.x;
  for (let y = TOP + offset.y; ; y += cell.y) {
    for (let x = left; x === left || x + width <= LEFT + shelf; x += cell.x) {
      const spot = { left: x, top: y, right: x + width, bottom: y + height };
      if (!taken.some((other) => touches(spot, other))) return { x, y };
    }
  }
}

export function personalLayout(
  sessions: readonly SessionInfo[],
  previous: CanvasPositions = {},
  pinned: ReadonlySet<string> = new Set(),
  flow: FlowDirection = DEFAULT_FLOW,
): CanvasPositions {
  const cell = cellOf(flow);
  const blocks = new Map<string, SessionInfo[]>();
  const keyOf = taskKeys(dedupe(sessions));
  for (const session of dedupe(sessions)) {
    const key = keyOf(session);
    const cards = blocks.get(key) ?? [];
    cards.push(session);
    blocks.set(key, cards);
  }
  const positions: CanvasPositions = {};
  for (const cards of blocks.values()) {
    for (const card of cards) {
      const placed = previous[cardKey(card.sessionId)];
      if (placed) positions[cardKey(card.sessionId)] = placed;
    }
  }
  const spotsOf = (cards: readonly SessionInfo[]) =>
    cards.flatMap((card) => positions[cardKey(card.sessionId)] ?? []);
  const absent = Object.entries(previous)
    .filter(([key]) => positions[key] === undefined)
    .map(([, spot]) => span([spot]));
  const claimed = new Map<string, Span>();
  for (const [key, cards] of blocks) {
    const spots = spotsOf(cards);
    if (spots.length > 0) claimed.set(key, span(spots));
  }
  const neighbours = (key: string) =>
    [...claimed].filter(([other]) => other !== key).map(([, area]) => area);
  const around = (key: string) => [...absent, ...neighbours(key)];
  const size = (area: Span) => (area.right - area.left) * (area.bottom - area.top);
  for (const [key, area] of [...claimed].sort(([, a], [, b]) => size(b) - size(a))) {
    const cards = blocks.get(key) ?? [];
    if (cards.some((card) => pinned.has(cardKey(card.sessionId)))) continue;
    const spread = scattered(
      cards.flatMap((card) => positions[cardKey(card.sessionId)] ?? []),
      cell,
    );
    if (!spread || !neighbours(key).some((other) => touches(area, other))) continue;
    claimed.delete(key);
    for (const card of cards) delete positions[cardKey(card.sessionId)];
  }
  const ordered = [...blocks].sort(
    ([left, a], [right, b]) =>
      Number(b.some(leadsTask)) - Number(a.some(leadsTask)) || left.localeCompare(right),
  );
  const fresh: [string, SessionInfo[]][] = [];
  for (const [key, cards] of ordered) {
    if (spotsOf(cards).length === 0) {
      fresh.push([key, cards]);
      continue;
    }
    const block = new Map(cards.map((card) => [card.sessionId, card]));
    for (const { card } of tiers(cards).flat()) {
      if (positions[cardKey(card.sessionId)]) continue;
      const mine = spotsOf(cards);
      const upstream = spotsOf(
        feeders(card, block).map((id) => block.get(id) as SessionInfo),
      ).reduce<CanvasPoint | undefined>(
        (far, spot) => (!far || alongOf(flow, spot) > alongOf(flow, far) ? spot : far),
        undefined,
      );
      const area = span(mine);
      const needed = card.santaro?.dependencies ?? [];
      const tied = leans(card, block).some((id) => needed.includes(id));
      const lean = tied ? { x: 0, y: 0 } : sway(card.sessionId);
      const next = flowPoint(flow, PITCH[flow].along, 0);
      const wanted = upstream
        ? { x: upstream.x + next.x + lean.x, y: upstream.y + next.y + lean.y }
        : { x: area.left + lean.x, y: area.top + lean.y };
      const spot = roomFor(wanted, mine, around(key), flow);
      if (!spot) {
        for (const moving of cards) delete positions[cardKey(moving.sessionId)];
        claimed.delete(key);
        fresh.push([key, cards]);
        break;
      }
      positions[cardKey(card.sessionId)] = spot;
      claimed.set(key, span([...mine, spot]));
    }
  }
  const total = blocks.size === 0 ? 0 : [...blocks.values()].flat().length + absent.length;
  const shelf = Math.max(SHELF_COLUMNS, Math.ceil(Math.sqrt(total * 2.5))) * cell.x;
  for (const [key, cards] of fresh) {
    const rows = tiers(cards);
    const block = new Map(cards.map((card) => [card.sessionId, card]));
    const first = Math.min(...rows.flat().map((slot) => slot.column));
    const shape = rows.flatMap((row, level) =>
      row.map(({ card, column }) => {
        const lean = sway(chainHead(card, block));
        const at = flowPoint(
          flow,
          level * PITCH[flow].along,
          Math.round((column - first) * PITCH[flow].across),
        );
        return { key: cardKey(card.sessionId), x: at.x + lean.x, y: at.y + lean.y };
      }),
    );
    const area = span(shape);
    const origin = freeSpot(
      area.right - area.left,
      area.bottom - area.top,
      shelf,
      around(key),
      { x: nudge(`left ${key}`, 32), y: nudge(`top ${key}`, 44) },
      cell,
    );
    const placed: CanvasPoint[] = [];
    for (const card of shape) {
      const spot = { x: origin.x + card.x - area.left, y: origin.y + card.y - area.top };
      positions[card.key] = spot;
      placed.push(spot);
    }
    claimed.set(key, span(placed));
  }
  return positions;
}

export function projectTitle(s: SessionInfo): { title: string; subtitle: string } {
  const id = s.repo?.repoId;
  if (!id) return { title: lastSegment(s.projectPath) || s.projectName, subtitle: s.projectPath };
  if (/^[0-9a-f]{7,64}$/.test(id)) {
    const root = repoRootOf(s.projectPath, s.repo?.relativeCwd ?? "");
    return { title: lastSegment(root) || s.projectName, subtitle: `root ${id.slice(0, 10)}` };
  }
  return { title: lastSegment(id) || id, subtitle: id };
}

export function cardDomain(s: SessionInfo): CanvasCard["domain"] {
  const d = s.domain;
  if (!d || d.label === "unknown") return undefined;
  return { label: d.label, confidence: d.confidence, manual: d.source === "override" };
}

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

export function cableRank(link: CanvasLink): number {
  if (link.santaro) return link.label === "" ? 0 : link.directed ? 1 : OPTIONAL;
  if (link.level !== "none") return 2;
  return link.directed ? OPTIONAL : OPTIONAL + 1;
}

const OPTIONAL = 3;

function impliedParents(links: readonly CanvasLink[]): Set<CanvasLink> {
  const parents = links.filter((link) => cableRank(link) === 0);
  const spawned = new Set(parents.map((link) => `${link.source}>${link.target}`));
  const fed = links.filter((link) => cableRank(link) === 1);
  return new Set(
    parents.filter((parent) =>
      fed.some(
        (link) => link.target === parent.target && spawned.has(`${parent.source}>${link.source}`),
      ),
    ),
  );
}

export function trunkLinks(links: readonly CanvasLink[]): CanvasLink[] {
  const roots = new Map<string, string>();
  const find = (id: string): string => {
    const parent = roots.get(id);
    if (parent === undefined || parent === id) return id;
    const root = find(parent);
    roots.set(id, root);
    return root;
  };
  const implied = impliedParents(links);
  const kept = new Set<CanvasLink>();
  for (const link of [...links].sort((a, b) => cableRank(a) - cableRank(b))) {
    const a = find(link.source);
    const b = find(link.target);
    if (implied.has(link) || (cableRank(link) >= OPTIONAL && a === b)) continue;
    roots.set(a, b);
    kept.add(link);
  }
  return links.filter((link) => kept.has(link));
}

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
    const parent =
      byId.get(parentId.replace(/^santaro-orchestrator:/, "")) ?? runById.get(parentId);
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
