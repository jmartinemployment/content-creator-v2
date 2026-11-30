/**
 * GeekAPI Content Creator surface (/api/geek-content-creator).
 * Proxied via /api/cw same-origin helper (Bearer forward).
 */

import { briefAsSaved, type ContentBrief } from "@/lib/content-creator/brief-catalog";
import type { SiteSectionContext } from "@/lib/types";
import type { SavedSerpParseResult } from "@/lib/content-creator/serp-lens";
import type { GccPartnerToolReadiness } from "@/services/workflow-tools-hub";

const API_BASE = "/api/cw";

export class ApiError extends Error {
  /** The body the server answered with, as it came. `message` is the sentence in it. */
  readonly body: string;

  constructor(message: string, public status: number, body?: string) {
    super(message);
    this.name = "ApiError";
    this.body = body ?? message;
  }
}

/**
 * The sentence a refused request carries, for the screen.
 *
 * GeekAPI refuses with JSON: `{ "error": "..." }` from a route, or a document with a `title` when a
 * request failed in a way no route handled. Printed as text, the braces, the field names and the
 * trace id went on the page: on 2026-10-14 the Profile of "Cash Flow Forecasting: Automated
 * Enterprise Resource Planning" showed a whole such document under "Site URL". A body that is
 * neither, the proxy's own plain text included, is shown as it came.
 */
export function refusalText(body: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return body;
  }
  if (typeof parsed === "string") return parsed.trim() || body;
  if (typeof parsed !== "object" || parsed === null) return body;

  const fields = parsed as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  const error = text(fields.error);
  if (error) return error;

  const title = text(fields.title);
  if (!title) return body;
  const rest = [text(fields.detail)];
  // ASP.NET's own refusal of a body it cannot read names each field under `errors`.
  if (typeof fields.errors === "object" && fields.errors !== null) {
    for (const messages of Object.values(fields.errors as Record<string, unknown>)) {
      if (Array.isArray(messages)) rest.push(...messages.map(text));
    }
  }
  return [title, ...rest.filter((line) => line.length > 0)].join(" ");
}

/** The error a refused response is read into: its sentence for the screen, its body kept whole. */
export async function refusalOf(response: Response): Promise<ApiError> {
  const body = (await response.text().catch(() => "")) || response.statusText;
  return new ApiError(refusalText(body), response.status, body);
}

export interface GccSerpIndex {
  organicTitles: string[];
  organicUrls: string[];
  peopleAlsoAsk: string[];
  relatedSearches: string[];
}

async function gccRequest<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers: {
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
        ...init?.headers,
      },
    });
  } catch {
    throw new ApiError("Could not reach GeekAPI Content Creator.", 0);
  }

  if (!response.ok) {
    throw await refusalOf(response);
  }

  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export function parseSiteSectionJson(
  json: string | null | undefined,
): SiteSectionContext | null {
  if (!json?.trim()) return null;
  try {
    // Sections stored before the rename carry the run id under one of three older names.
    const parsed = JSON.parse(json) as SiteSectionContext & {
      siteAnalysisProfileId?: string;
      siteAnalysisId?: string;
      projectSiteCrawlRunId?: string;
    };
    if (!parsed.relatedPages?.length) return null;
    return {
      ...parsed,
      projectSiteRunId:
        parsed.projectSiteRunId ||
        parsed.projectSiteCrawlRunId ||
        parsed.siteAnalysisProfileId ||
        parsed.siteAnalysisId ||
        "",
    };
  } catch {
    return null;
  }
}

export interface ProjectBriefSaved {
  version: number;
  revisionId: string;
  savedAtUtc: string;
  topic: string | null;
}

/**
 * Save the project's brief and keyword (fix-project-persistence GA1; plans/project-api-contract.md §2).
 *
 * `expectedVersion` is required: a save without it cannot be refused when stale, and would overwrite
 * whatever changed since. Any brief saves, complete or not; completeness gates Generate only.
 */
export function patchProjectBrief(
  projectId: string,
  body: { briefJson: string; topic: string; expectedVersion: number },
): Promise<ProjectBriefSaved> {
  return gccRequest<ProjectBriefSaved>(
    `/api/geek-content-creator/projects/${encodeURIComponent(projectId)}/brief`,
    {
      method: "PATCH",
      body: JSON.stringify({
        briefJson: body.briefJson,
        // Blank leaves the topic as it is server-side; Topic is required, so a save can only refine it.
        topic: body.topic.trim() || null,
        expectedVersion: body.expectedVersion,
      }),
    },
  );
}

/** Generate from the project's saved brief (GA2; contract §3). The output types are chosen per run. */
export function generateProject(
  projectId: string,
  opts: {
    provider: string;
    outputTypes: string[];
    acknowledgeStaleGrounding?: boolean;
    /**
     * When tool pages are among the output types: only these partners, each one of the project's
     * declared partner URLs. Omitted is every partner. Jeff, 2026-10-09: "Seeing as a single tool
     * can fail, need a way to select just one tool."
     */
    tools?: string[];
    /**
     * "Also write image prompts". Sent only when ticked: the server writes none otherwise. They are an
     * extra model call per page and per piece, and were written on every run until 2026-11-04.
     */
    imagePrompts?: boolean;
  },
): Promise<GccGenerateResult> {
  return gccRequest<GccGenerateResult>(
    `/api/geek-content-creator/projects/${encodeURIComponent(projectId)}/generate`,
    {
      method: "POST",
      body: JSON.stringify({
        provider: opts.provider,
        outputTypes: opts.outputTypes,
        acknowledgeStaleGrounding: opts.acknowledgeStaleGrounding === true,
        ...(opts.tools && opts.tools.length > 0 ? { tools: opts.tools } : {}),
        ...(opts.imagePrompts === true ? { imagePrompts: true } : {}),
      }),
    },
  );
}

/**
 * Repurpose: write short pieces (an email, a social post, an ad) from one page of the project, a
 * pillar, a blog or a tool page, as it was written: nothing is approved first (Jeff, 2026-10-18). They are saved under that page, and the page's earlier pieces of the same types are
 * deleted first. A run like a Generate: 202 with a job to follow on the hub.
 *
 * The server refuses, having started nothing, a page that is not a pillar, blog or tool page with
 * text, a type that is not a short piece, an incomplete brief, a site that is not crawled,
 * and a second run while a Generate or a Repurpose is going on the project.
 */
export function repurposePage(
  projectId: string,
  pageId: string,
  opts: { provider: string; outputTypes: string[]; imagePrompts?: boolean },
): Promise<{ jobId: string; projectId: string; pageId: string; status: string }> {
  return gccRequest(
    `/api/geek-content-creator/projects/${encodeURIComponent(projectId)}/pages/${encodeURIComponent(pageId)}/repurpose`,
    {
      method: "POST",
      body: JSON.stringify({
        provider: opts.provider,
        outputTypes: opts.outputTypes,
        ...(opts.imagePrompts === true ? { imagePrompts: true } : {}),
      }),
    },
  );
}

/**
 * When the brief a version was generated from was saved, from the version's metadata (J7; contract
 * §3). Null for every version written before GeekAPI records it.
 */
export const BRIEF_REVISION_SAVED_AT_KEY = "briefRevisionSavedAtUtc";

export function briefRevisionSavedAt(metadataJson: string | null | undefined): string | null {
  if (!metadataJson) return null;
  try {
    const parsed = JSON.parse(metadataJson) as Record<string, unknown> | null;
    const raw = parsed?.[BRIEF_REVISION_SAVED_AT_KEY];
    return typeof raw === "string" && raw.trim() ? raw : null;
  } catch {
    return null;
  }
}

/** A Generate on a project, as the server holds it. */
export interface GccProjectRun {
  /** What the page joins on the hub to follow a run that is still going. */
  jobId: string;
  status: "running" | "ready" | "failed" | string;
  requestedTypes: string[];
  provider: string;
  startedAtUtc: string;
  finishedAtUtc?: string | null;
  briefRevisionSavedAtUtc: string;
  /** What an ended run recorded: what it saved, what it refused by name, the pre-flight, the gaps. */
  resultJson?: string | null;
  error?: string | null;
  /** The page a Repurpose was written from. Absent on a Generate. */
  sourcePageId?: string | null;
}

/**
 * The project's newest Generate -- the one going now, or the last to end -- or null when it has
 * never run. Read once when the workspace opens: a run reports over the hub, which only a page that
 * was open at the time hears, so without this a reload during a run shows nothing running and a
 * reload after one loses what it reported.
 */
export async function getLatestProjectRun(projectId: string): Promise<GccProjectRun | null> {
  const body = await gccRequest<{ run: GccProjectRun | null }>(
    `/api/geek-content-creator/projects/${encodeURIComponent(projectId)}/generate/latest`,
  );
  return body.run ?? null;
}

/**
 * The newest Repurpose of one page -- the one going now, or the last to end -- or null when the page
 * has never been repurposed. Read when a pillar, blog or tool page is opened, for the reason
 * getLatestProjectRun is read when the workspace opens: what a run refused is otherwise on the page
 * only while the page that watched it stays open. Apart from the project's newest Generate, which a
 * Repurpose never takes the place of.
 */
export async function getLatestPageRepurpose(projectId: string, pageId: string): Promise<GccProjectRun | null> {
  const body = await gccRequest<{ run: GccProjectRun | null }>(
    `/api/geek-content-creator/projects/${encodeURIComponent(projectId)}/pages/${encodeURIComponent(pageId)}/repurpose/latest`,
  );
  return body.run ?? null;
}

/** One row of a Generate run's record (grounding, call, verdict, batch, outcome, …). */
export interface GccGenerateJobEvent {
  id: number;
  jobId: string;
  seq: number;
  atUtc: string;
  kind: string;
  piece: string | null;
  payloadJson: string;
}

/**
 * A run's full record: what it was grounded on, every model call, every verdict, every outcome.
 * What to open when a type is refused and the one-line note is not enough to fix it.
 */
export async function getGenerateJobEvents(
  projectId: string,
  jobId: string,
): Promise<{ jobId: string; status: string; error: string | null; events: GccGenerateJobEvent[] }> {
  return gccRequest(
    `/api/geek-content-creator/projects/${encodeURIComponent(projectId)}/generate/${encodeURIComponent(jobId)}/events`,
  );
}

/** Every draft on the project (contract §4). */
export function listProjectArtifacts(projectId: string): Promise<GccArtifact[]> {
  return gccRequest<GccArtifact[]>(
    `/api/geek-content-creator/projects/${encodeURIComponent(projectId)}/artifacts`,
  );
}

export interface GccArtifact {
  id: string;
  createId: string;
  parentArtifactId?: string | null;
  type: string;
  name: string;
  status: string;
  createdAtUtc: string;
  updatedAtUtc: string;
  /**
   * The page's newest version: its number, and when it was written. On the project's draft list.
   *
   * A project has one page per type and name, and a Generate rewrites it as a new version, so
   * `createdAtUtc` -- when the page was first made -- is not when the text on it was written.
   */
  latestVersionNumber?: number | null;
  latestVersionAtUtc?: string | null;
}

export interface GccArtifactVersion {
  id: string;
  artifactId: string;
  versionNumber: number;
  bodyDocumentJson: string;
  metadataJson?: string | null;
  createdAtUtc: string;
}

export interface GccStaleGroundingError {
  error: "stale_site_analysis";
  message: string;
  lastAnalyzedAtUtc: string;
  analysisAgeDays: number;
  staleAfterDays: number;
  domain: string;
  projectSiteRunId?: string;
}

export interface GccGenerateResult {
  /** Present once GeekAPI runs generate as a job: join it on the hub and await events. */
  jobId?: string;
  createId?: string;
  status?: string;
  /* The shapes a synchronous generate returned. Kept so the UI works against a GeekAPI that has
     not yet been deployed with the job runner -- this frontend ships first, deliberately, so
     there is no window where the two disagree. */
  artifact?: GccArtifact;
  version?: GccArtifactVersion;
  created?: Array<{ artifact: GccArtifact; version: GccArtifactVersion }>;
  /**
   * What was not written, each named with its type — a whole content type that failed, or a
   * partner tool page that could not be grounded while the others still saved.
   */
  refusals?: string[];
  /** Pieces that were saved with a gap the operator should see, prefixed by type. */
  warnings?: string[];
  /** The tool pre-flight that decided which partners were drafted. Empty for every other type. */
  preflight?: GccPartnerToolReadiness[];
}

export interface GccSeoReport {
  targetKeyword: string;
  score: number;
  wordCount: number;
  sectionCount: number;
  keywordDensityPercent: number;
  checks: Array<{
    id: string;
    label: string;
    passed: boolean;
    detail: string;
    fixHint?: string | null;
  }>;
  applyFeedback: string;
}

export interface GccPolishReport {
  score: number;
  shipReady: boolean;
  wordCount: number;
  sentenceCount: number;
  avgSentenceWords: number;
  checks: Array<{
    id: string;
    label: string;
    passed: boolean;
    detail: string;
    fixHint?: string | null;
  }>;
  applyFeedback: string;
}

export function listGccVersions(artifactId: string): Promise<GccArtifactVersion[]> {
  return gccRequest<GccArtifactVersion[]>(
    `/api/geek-content-creator/versions?artifactId=${encodeURIComponent(artifactId)}`,
  );
}

/**
 * Download this project's generated content as a zip of HTML documents.
 *
 * Restores the export v1 had (ReviewPublishPanel -> downloadHtmlExport), which in this repo exists
 * but is project-scoped and mounted nowhere. The create-scoped export already exists server-side
 * and is ownership-checked; only a caller was missing.
 *
 * Points at the v1 surface. It briefly pointed at the -v2 export, which reads GccV2 jobs -- a store
 * this path never writes -- so it returned an empty archive for every create. The v1 endpoint reads
 * the artifacts themselves.
 *
 * The archive is foldered by content type with image prompts in their own tree, never mixed into
 * the prose.
 *
 * Not gccRequest: the response is a zip, not JSON.
 */
export async function downloadProjectHtmlExport(projectId: string): Promise<void> {
  const path = `/api/geek-content-creator/projects/${encodeURIComponent(projectId)}/export/html`;
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`);
  } catch {
    throw new ApiError("Could not reach GeekAPI Content Creator.", 0);
  }
  if (!response.ok) {
    throw await refusalOf(response);
  }

  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${projectId}-html-export.zip`;
  link.click();
  URL.revokeObjectURL(url);
}

/**
 * Download one page -- the pillar alone, one tool page, the blog -- as a standalone HTML file, from
 * its newest version. The project export is every page as a zip; this is the page on screen
 * (Jeff, 2026-10-09: "Why can't I export just Pillar from this run?"). The file name is the server's,
 * read from Content-Disposition, so it matches the file the zip would hold.
 */
export async function downloadArtifactHtmlExport(artifactId: string, fallbackName: string): Promise<void> {
  const path = `/api/geek-content-creator/artifacts/${encodeURIComponent(artifactId)}/export/html`;
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`);
  } catch {
    throw new ApiError("Could not reach GeekAPI Content Creator.", 0);
  }
  if (!response.ok) {
    throw await refusalOf(response);
  }

  const disposition = response.headers.get("Content-Disposition") ?? "";
  const named = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition)?.[1];
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = named ? decodeURIComponent(named) : `${fallbackName}.html`;
  link.click();
  URL.revokeObjectURL(url);
}

/**
 * Download a PDF / LinkedIn document as the PDF that is posted: one slide a page, made by GeekAPI
 * from the saved deck. The file name is the server's, the deck's title.
 */
export async function downloadGccVersionPdf(versionId: string, fallbackName: string): Promise<void> {
  const path = `/api/geek-content-creator/versions/${encodeURIComponent(versionId)}/pdf`;
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`);
  } catch {
    throw new ApiError("Could not reach GeekAPI Content Creator.", 0);
  }
  if (!response.ok) {
    throw await refusalOf(response);
  }

  const disposition = response.headers.get("Content-Disposition") ?? "";
  const named = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition)?.[1];
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = named ? decodeURIComponent(named) : `${fallbackName}.pdf`;
  link.click();
  URL.revokeObjectURL(url);
}

/** Parse a 409 Conflict body from Generate when site grounding is stale. */
export function parseStaleGroundingError(err: unknown): GccStaleGroundingError | null {
  if (!(err instanceof ApiError) || err.status !== 409) return null;
  try {
    const body = JSON.parse(err.body) as Partial<GccStaleGroundingError>;
    if (body.error !== "stale_site_analysis") return null;
    return body as GccStaleGroundingError;
  } catch {
    return null;
  }
}

/* ------------------- create keyword-source uploads ------------------- */

export type GccSerpOrganic = { title: string; url: string; position: number };

export type GccSerpShape = {
  dominantFormats: string[];
  titlePatterns: string[];
  guidance: string;
  hasPeopleAlsoAsk: boolean;
  organicCount: number;
  pageHint: string | null;
};

/** A parsed Keyword (Google SERP) upload — present only for category "KeywordResult". */
export type GccParsedSerpPage = {
  id: string;
  fileName: string;
  organics: GccSerpOrganic[];
  relatedSearches: string[];
  shape: GccSerpShape;
  parseWarning: string | null;
};

export function seoGccVersion(
  versionId: string,
  keyword: string,
): Promise<GccSeoReport> {
  const q = encodeURIComponent(keyword);
  return gccRequest<GccSeoReport>(
    `/api/geek-content-creator/versions/${versionId}/seo?keyword=${q}`,
  );
}

export function polishGccVersion(versionId: string): Promise<GccPolishReport> {
  return gccRequest<GccPolishReport>(
    `/api/geek-content-creator/versions/${versionId}/polish`,
  );
}

/* --------------------- readable artifact rendering --------------------- */

type SerpRun = { text?: string; bold?: boolean; italic?: boolean; href?: string };
type SerpParagraph = {
  type?: string;
  runs?: SerpRun[];
  ordered?: boolean;
  items?: SerpRun[][];
  /** Source URL on a block quotation. */
  cite?: string;
};
type DocSection = {
  tag?: string;
  heading?: string;
  paragraphs?: SerpParagraph[];
  href?: string;
  children?: DocSection[];
  imagePrompt?: string;
};
type WireDocument = { lede?: DocSection; sections?: DocSection[] };

function escHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderRuns(runs: SerpRun[] | undefined): string {
  return (runs ?? [])
    .map((r) => {
      let t = escHtml(r.text ?? "");
      if (!t) return "";
      if (r.bold) t = `<strong>${t}</strong>`;
      if (r.italic) t = `<em>${t}</em>`;
      if (r.href) {
        t = `<a href="${escHtml(r.href)}" target="_blank" rel="noopener noreferrer">${t}</a>`;
      }
      return t;
    })
    .join("");
}

function renderParagraph(p: SerpParagraph): string {
  // A quote is a real block, not prose that happens to start with "According to". The backend
  // renders <blockquote cite>; without this it would draw here as an ordinary paragraph and the
  // attribution would vanish.
  if (p.type === "quote") {
    const cite = p.cite?.trim()
      ? `<footer><cite>${escHtml(p.cite.trim())}</cite></footer>`
      : "";
    return `<blockquote>${renderRuns(p.runs ?? [])}${cite}</blockquote>`;
  }
  if (p.type === "list" || Array.isArray(p.items)) {
    const tag = p.ordered ? "ol" : "ul";
    const items = (p.items ?? []).map((it) => `<li>${renderRuns(it)}</li>`).join("");
    return `<${tag}>${items}</${tag}>`;
  }
  const inner = renderRuns(p.runs);
  return inner ? `<p>${inner}</p>` : "";
}

function renderSection(s: DocSection, depth: number): string {
  const level = s.tag && /^h[1-6]$/i.test(s.tag)
    ? s.tag.toLowerCase()
    : depth <= 0
      ? "h2"
      : "h3";
  const parts: string[] = [];
  if (s.heading?.trim()) parts.push(`<${level}>${escHtml(s.heading)}</${level}>`);
  for (const p of s.paragraphs ?? []) {
    const r = renderParagraph(p);
    if (r) parts.push(r);
  }
  // Image prompts are deliberately not drawn in the prose. They are production instructions for
  // an image generator, not something a reader reads, and inline they break the page you are trying
  // to judge (Jeff, 2026-09-23: "in line image prompt is specifically said no to"). They ship as
  // their own files in the export, under image-prompts/<type>/, one per H1 and H2.
  for (const c of s.children ?? []) parts.push(renderSection(c, depth + 1));
  return parts.join("\n");
}

function docToHtml(doc: WireDocument): string {
  const blocks: string[] = [];
  if (doc.lede) blocks.push(renderSection(doc.lede, 0));
  for (const s of doc.sections ?? []) blocks.push(renderSection(s, 0));
  return blocks.filter(Boolean).join("\n");
}

function isWireDocument(v: unknown): v is WireDocument {
  return !!v && typeof v === "object" && ("lede" in v || "sections" in v);
}

/**
 * Text the model wrote, as paragraphs: a blank line starts a new one and a single line break stays a
 * line break. Escaped: this is text, and is never read as markup.
 */
function textToHtml(text: string): string {
  return text
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => `<p>${escHtml(block).replace(/\n/g, "<br>")}</p>`)
    .join("\n");
}

/**
 * A short piece, drawn as what it is. An email is a subject, a body and the text of its button; a
 * social post or an ad is its text. Null for anything else.
 *
 * Until 2026-10-12 an email drew its body alone -- no subject, no button text -- and the body was
 * put on the page as markup, unescaped; a post had no drawing at all and showed as raw data. The
 * image prompt each carries is on the Image prompts tab, as every page's is.
 */
function shortPieceToHtml(p: Record<string, unknown>): string | null {
  const str = (key: string) => (typeof p[key] === "string" ? (p[key] as string).trim() : "");

  if (str("subject") && str("body")) {
    const rows = [`<p><strong>Subject:</strong> ${escHtml(str("subject"))}</p>`, textToHtml(str("body"))];
    if (str("ctaLabel")) rows.push(`<p><strong>Button text:</strong> ${escHtml(str("ctaLabel"))}</p>`);
    return rows.join("\n");
  }

  // A post is its text and nothing beside it but its image prompt.
  if (str("text") && Object.keys(p).every((key) => key === "text" || key === "imagePrompt")) {
    return textToHtml(str("text"));
  }

  return null;
}

/** One scene of a saved video script. */
interface ScriptScene {
  startSeconds: number;
  say: string;
  onScreen: string;
  show: string;
  from: string;
}

/**
 * A video script as GeekAPI saves it (GccVideoScript.Saved), or null when the body is not one. Nothing is
 * inferred: a body without scenes that each carry something to say is not read as a script.
 */
function readScript(p: Record<string, unknown>): {
  title: string;
  scenes: ScriptScene[];
  caption: string;
  target: { name: string; url: string };
  words: number;
  seconds: number;
} | null {
  if (!Array.isArray(p.scenes) || p.scenes.length === 0) return null;
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const scenes = (p.scenes as unknown[]).map((scene) => {
    const s = (scene ?? {}) as Record<string, unknown>;
    return { startSeconds: num(s.startSeconds), say: str(s.say), onScreen: str(s.onScreen), show: str(s.show), from: str(s.from) };
  });
  if (scenes.some((scene) => !scene.say)) return null;
  const target = (p.target ?? {}) as Record<string, unknown>;
  return {
    title: str(p.title),
    scenes,
    caption: str(p.caption),
    target: { name: str(target.name), url: str(target.url) },
    words: num(p.words),
    seconds: num(p.seconds),
  };
}

/** A time from the start, as a script's table shows it: "0:04", "2:10". */
function clock(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** How many words a saved script speaks and how long it reads, or null when the body is not a script. */
export function scriptFacts(bodyDocumentJson: string): { words: number; seconds: number } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyDocumentJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const script = readScript(parsed as Record<string, unknown>);
  return script ? { words: script.words, seconds: script.seconds } : null;
}

/**
 * A video script, drawn as it is read: its title, a row for each scene, the caption, and the page it
 * sends its viewer to. Every part is text and is escaped. The address is shown as text, to copy.
 */
function scriptToHtml(p: Record<string, unknown>): string | null {
  const script = readScript(p);
  if (!script) return null;

  const rows = script.scenes.map(
    (scene) =>
      `<tr><td>${clock(scene.startSeconds)}</td><td>${escHtml(scene.say)}</td><td>${escHtml(scene.onScreen)}</td>` +
      `<td>${escHtml(scene.show)}</td><td>${escHtml(scene.from)}</td></tr>`,
  );
  const parts = [
    `<h2>${escHtml(script.title)}</h2>`,
    `<table><thead><tr><th>Time</th><th>Say</th><th>Words on screen</th><th>Show</th><th>From</th></tr></thead><tbody>${rows.join("")}</tbody></table>`,
  ];
  if (script.caption) parts.push("<h3>Caption</h3>", textToHtml(script.caption));
  parts.push(
    "<h3>Target</h3>",
    `<p>${escHtml(script.target.name)}${script.target.url ? `<br>${escHtml(script.target.url)}` : "<br>No address: the page was not found in your site’s crawl."}</p>`,
  );
  return parts.join("\n");
}

/** What a slide is, said beside its number. A partner's slide says the partner instead. */
const DECK_SLIDE_KINDS: Record<string, string> = {
  cover: "Cover",
  problem: "The problem",
  approach: "The approach",
  next: "What to do next",
};

/**
 * A PDF / LinkedIn document as it is saved, or null when the body is not one: its slides in order
 * (the cover first), what each one is, the post, and the links for the first comment.
 *
 * What a slide is comes from the saved `slides` list and never from where a section stands, as on
 * the server (GccLinkedInDocument.ReadSaved): a page with no such list is not read as a deck.
 */
function readDeck(p: Record<string, unknown>): {
  slides: { section: DocSection; what: string }[];
  post: string;
  firstComment: string;
} | null {
  if (!Array.isArray(p.slides) || !isWireDocument(p.body)) return null;
  const doc = p.body as WireDocument;
  if (!doc.lede) return null;
  const sections = [doc.lede, ...(doc.sections ?? [])];
  if (p.slides.length !== sections.length) return null;

  const slides = sections.map((section, i) => {
    const listed = (p.slides as unknown[])[i] as { kind?: unknown; partner?: unknown } | null;
    const partner = typeof listed?.partner === "string" ? listed.partner.trim() : "";
    const kind = typeof listed?.kind === "string" ? listed.kind : "";
    return { section, what: partner || DECK_SLIDE_KINDS[kind] || "" };
  });
  return {
    slides,
    post: typeof p.caption === "string" ? p.caption.trim() : "",
    firstComment: typeof p.firstComment === "string" ? p.firstComment.trim() : "",
  };
}

/**
 * How many slides a saved deck has and how long its post is, or null when the body is not a deck.
 * A deck has no word target: these are stated, not judged.
 */
export function deckFacts(
  bodyDocumentJson: string,
): { slides: number; postWords: number; postCharacters: number } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyDocumentJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const deck = readDeck(parsed as Record<string, unknown>);
  if (!deck) return null;
  return {
    slides: deck.slides.length,
    postWords: deck.post.split(/\s+/).filter(Boolean).length,
    postCharacters: deck.post.length,
  };
}

/**
 * A deck, drawn as what is posted: each slide with its number and what it is, then the LinkedIn post
 * the document is attached to, then the links to paste as the first comment under the post. The post
 * and the comment are text and are escaped; a link in the comment is shown as its address, to copy.
 */
function deckToHtml(p: Record<string, unknown>): string | null {
  const deck = readDeck(p);
  if (!deck) return null;

  const rows: string[] = [];
  deck.slides.forEach(({ section, what }, i) => {
    rows.push(
      `<p><strong>Slide ${i + 1} of ${deck.slides.length}</strong>${what ? ` · ${escHtml(what)}` : ""}</p>`,
    );
    if (section.heading?.trim()) rows.push(`<h3>${escHtml(section.heading)}</h3>`);
    for (const paragraph of section.paragraphs ?? []) {
      const drawn = renderParagraph(paragraph);
      if (drawn) rows.push(drawn);
    }
  });

  if (deck.post) rows.push("<h2>The LinkedIn post</h2>", textToHtml(deck.post));
  if (deck.firstComment) {
    rows.push(
      "<h2>The first comment</h2>",
      "<p><em>Paste this as the first comment under the post. The post itself carries no link.</em></p>",
      textToHtml(deck.firstComment),
    );
  }
  return rows.join("\n");
}

/**
 * Render a stored artifact body (CWV2 ContentDocument, image-prompt, or tool JSON) into
 * readable HTML for `dangerouslySetInnerHTML`. Returns null when it can't produce a
 * meaningful render (caller can fall back to a collapsed JSON view).
 */
export function renderArtifactBody(bodyDocumentJson: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyDocumentJson);
  } catch {
    return null;
  }

  // A PDF / LinkedIn document: its slides, its post and its first comment. Before the page's
  // branch, because a deck's slides are stored in the document every page is.
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const deck = deckToHtml(parsed as Record<string, unknown>);
    if (deck) return deck;
  }

  // Long-form ContentDocument (top-level or nested under .body for tool pages).
  if (isWireDocument(parsed)) return docToHtml(parsed);
  if (parsed && typeof parsed === "object" && isWireDocument((parsed as Record<string, unknown>).body)) {
    const p = parsed as Record<string, unknown>;
    const rows: string[] = [];
    // The page title is its h1, and the summary is the hero text directly under it (Jeff, 2026-10-07). Both were
    // missing: the title was drawn as an h2, and the summary was dropped on 2026-09-23 when it sat in the
    // lede's slot. It now sits above the lede and does not take its place: title, hero summary, then the hook.
    if (typeof p.title === "string" && p.title.trim()) rows.push(`<h1>${escHtml(p.title)}</h1>`);
    if (typeof p.summary === "string" && p.summary.trim()) {
      rows.push(`<p class="hero-summary">${escHtml(p.summary)}</p>`);
    }
    rows.push(docToHtml(p.body as WireDocument));
    return rows.filter(Boolean).join("\n");
  }

  // An email, a social post, an ad or a video script: its own fields, as text.
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const piece = shortPieceToHtml(parsed as Record<string, unknown>) ?? scriptToHtml(parsed as Record<string, unknown>);
    if (piece) return piece;
  }

  // Field-based artifacts (image prompt, metadata packs): labeled fields, never raw JSON.
  if (parsed && typeof parsed === "object") {
    const p = parsed as Record<string, unknown>;
    const rows: string[] = [];
    const field = (label: string, key: string) => {
      const v = p[key];
      if (typeof v === "string" && v.trim()) {
        rows.push(`<p><strong>${escHtml(label)}:</strong> ${escHtml(v)}</p>`);
      }
    };
    if (typeof p.title === "string" && p.title.trim()) rows.push(`<h2>${escHtml(p.title)}</h2>`);
    field("Prompt", "prompt");
    field("Image prompt", "imagePrompt");
    field("Negative prompt", "negativePrompt");
    field("Meta description", "metaDescription");
    field("Summary", "summary");
    if (typeof p.body === "string" && p.body.trim()) rows.push(p.body); // may already be HTML
    if (rows.length) return rows.join("\n");
  }

  return null;
}

/** Best-effort plain preview from stored body JSON — fail closed to raw/pretty JSON. */
export function previewBodyDocument(bodyDocumentJson: string, max = 1200): string {
  try {
    const parsed = JSON.parse(bodyDocumentJson) as Record<string, unknown>;
    const body =
      (typeof parsed.body === "string" && parsed.body) ||
      (typeof parsed.content === "string" && parsed.content) ||
      "";
    const title = typeof parsed.title === "string" ? parsed.title : "";
    const prompt =
      (typeof parsed.prompt === "string" && parsed.prompt) ||
      (typeof parsed.imagePrompt === "string" && parsed.imagePrompt) ||
      "";
    if (title || body || prompt) {
      const text = [title, prompt, body].filter(Boolean).join("\n\n");
      return text.length > max ? `${text.slice(0, max)}…` : text;
    }
    // Image-prompt / structured artifacts: show pretty JSON (not opaque one-liner).
    const pretty = JSON.stringify(parsed, null, 2);
    return pretty.length > max ? `${pretty.slice(0, max)}…` : pretty;
  } catch {
    return bodyDocumentJson.length > max
      ? `${bodyDocumentJson.slice(0, max)}…`
      : bodyDocumentJson;
  }
}

/**
 * The brief as the JSON a Save sends. Written through `briefAsSaved`, so each of the three FAQ boxes
 * goes out as an array of rows, a question and its answer (2026-10-13), and a row the operator added
 * and typed nothing in is not saved.
 */
export function briefToJson(brief: ContentBrief): string {
  return JSON.stringify(briefAsSaved(brief));
}

export function parseSavedSerp(
  content: string,
  targetKeyword?: string | null,
): Promise<SavedSerpParseResult> {
  return gccRequest<SavedSerpParseResult>("/api/geek-content-creator/serp/parse", {
    method: "POST",
    body: JSON.stringify({
      content,
      targetKeyword: targetKeyword?.trim() || null,
    }),
  });
}

export interface HostIndexed {
  url: string;
  host: string | null;
  indexed: boolean;
  runId: string | null;
  /**
   * Whether this URL can actually be written from — the answer the gate uses.
   *
   * Indexed is not usable. A crawl can complete having been blocked at its first page, or against a
   * site that renders nothing without JavaScript, and still put a row in the index: that passes
   * "does an index exist" and gives a writer nothing. The server decides this once -- from the run's
   * page and chunk counts and from a search of the index itself -- so the form and the project gate
   * cannot answer it differently.
   */
  usable: boolean;
  /** Why not, in the operator's terms. Null when usable. */
  reason: string | null;
  pages: number | null;
  chunks: number | null;
}

/** The list a URL is entered in, as the index names it. */
export type DeclaredUrlList = "project-site" | "partner" | "competitors";

/**
 * Whether each URL can be written from, as a member of the list it is entered in.
 *
 * The only question that decides whether a project can use an entered URL, and the same answer the
 * server gives on save and before Generate. A URL that will not parse has no host and comes back not
 * indexed, so nothing checks syntax separately.
 *
 * The list is required because it is part of the question: Generate searches a URL's crawl as the
 * kind of list it is declared in, so a competitor is only usable if the index holds its pages as a
 * competitor crawl. The server refuses a check that does not say.
 */
export async function checkHostsIndexed(
  urls: string[],
  crawlType: DeclaredUrlList,
): Promise<HostIndexed[]> {
  const res = await gccRequest<{ results: HostIndexed[] }>("/api/rag/hosts-indexed", {
    method: "POST",
    body: JSON.stringify({ urls, crawlType }),
  });
  return res.results ?? [];
}

export interface ProjectSiteReadiness {
  seed: string;
  ready: boolean;
  runId: string | null;
  indexState: string | null;
  reason: string | null;
}

export interface SiteHostReference {
  sectionPath: string[];
  pageUrl: string;
  label: string;
  /**
   * The on-site page this reference passes through, or null when the section links the host
   * directly. A value is the hop that makes a tool page's partner visible.
   */
  viaPageUrl: string | null;
}

export interface SiteCrossReferencedHost {
  host: string;
  references: SiteHostReference[];
}

export interface SiteCrossReference {
  /** Hosts the site reaches, most-referenced first. */
  hosts: SiteCrossReferencedHost[];
  /** Anchors whose href would not resolve. Counted, not dropped. */
  unresolvedAnchors: number;
}

/** One partner's answer to the question the brief's Angle demands of the block quotation. */
export interface PartnerQuoteFinding {
  url: string;
  canAnswer: boolean;
  /** `answered` · `noanswer` · `unavailable` — the last is not a verdict on the partner. */
  outcome: string;
  quote: string | null;
  cite: string | null;
  reason: string | null;
}

export interface PartnerQuoteReadiness {
  angle: string;
  question: string;
  canAnswer: number;
  declared: number;
  results: PartnerQuoteFinding[];
}

/**
 * Whether each declared partner can answer the question this brief's Angle demands of the
 * blockquote — asked before Generate rather than discovered when a paid draft refuses.
 *
 * Distinct from `checkHostsIndexed`, which asks whether a URL has an index behind it at all. That
 * is a volume question, and volume is not fitness: a partner can carry nine thousand chunks and
 * still say nothing that answers `problem_solution` for this keyword.
 *
 * The partner list is read from the project server-side, not sent from here — the declared list is
 * what the content is obliged to name, and it is not the same set as the hosts that happen to be
 * indexed under the `partner` crawl type.
 */
export function checkPartnerQuoteReadiness(
  projectId: string,
  topic: string,
  angle: string,
  /** The provider the brief will be written with, so the check asks the question that writer will. */
  provider: string,
): Promise<PartnerQuoteReadiness> {
  return gccRequest<PartnerQuoteReadiness>(
    "/api/geek-content-creator/brief/partner-quote-readiness",
    { method: "POST", body: JSON.stringify({ projectId, topic, angle, provider }) },
  );
}
