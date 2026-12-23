import { z } from 'zod';

import {
  asIsoTimestamp,
  asReviewerLogin,
  asRevisionPhid,
  type IsoTimestamp,
  type ReviewerLogin,
  type RevisionPhid,
} from '../types/brand';

export interface PhabSample {
  readonly source: 'phab';
  readonly id: RevisionPhid;
  readonly revisionId?: number | undefined;
  // Patch author login. Absent on legacy rows collected before this field
  // existed; every fresh extract populates it.
  readonly author?: ReviewerLogin | undefined;
  readonly reviewer: ReviewerLogin;
  readonly requestedAt: IsoTimestamp;
  readonly firstActionAt: IsoTimestamp;
}

export interface PhabPendingSample {
  readonly source: 'phab';
  readonly id: RevisionPhid;
  readonly revisionId: number;
  // Patch author login. Absent on legacy rows collected before this field
  // existed; every fresh extract populates it.
  readonly author?: ReviewerLogin | undefined;
  readonly reviewer: ReviewerLogin;
  readonly requestedAt: IsoTimestamp;
  // True iff `reviewer` is a project tag whose pending request was satisfied
  // by an HNT member action while the revision is still in needs-review (i.e.,
  // the broader review is blocking on someone outside the team). The UI
  // demotes these into a "Accepted by us · waiting on others" sub-list and
  // excludes them from the red Overdue callout. Absent/false means a regular
  // pending entry.
  readonly acceptedByTeam?: boolean | undefined;
}

// Per-revision landing record — emitted once when a revision transitions to
// the "published" status. Separate from per-reviewer samples: one landing per
// revision, regardless of how many reviewers touched it. Author may be absent
// when the patch comes from a user outside the reviewer roster (same rule as
// PhabSample.author).
export interface PhabLanding {
  readonly source: 'phab';
  readonly id: RevisionPhid;
  readonly revisionId: number;
  readonly author?: ReviewerLogin | undefined;
  readonly createdAt: IsoTimestamp;
  // Earliest reviewer-action transaction. Null when the revision landed
  // without any recorded reviewer action (e.g. self-land, silent accept).
  readonly firstReviewAt: IsoTimestamp | null;
  readonly landedAt: IsoTimestamp;
  // Approximate: 1 + count of request-changes transactions. One-shot = 1.
  readonly reviewRounds: number;
}

export interface ExtractedTransactions {
  readonly samples: readonly PhabSample[];
  readonly pending: readonly PhabPendingSample[];
}

export interface PhabRevision {
  readonly id: number;
  readonly phid: string;
  readonly authorPhid: string;
  // Unix seconds. Compared against resumeCache.createdAt to decide whether a
  // cached transaction list is still valid, so no stale cache is ever served.
  readonly dateModified: number;
  // Unix seconds. The revision's own creation time — used as the start point
  // for cycle time (createdAt → landedAt). Optional so legacy callers and
  // test fixtures that pre-date landings still construct the type.
  readonly dateCreated?: number;
  // Current revision status slug ('needs-review', 'accepted', 'abandoned',
  // 'published', 'draft', etc.). Optional so legacy fixtures that pre-date
  // this field keep compiling; in production fetchRevisions always populates
  // it. extractSamplesFromTransactions treats undefined as open so pending
  // still emits for those legacy paths.
  readonly status?: string;
}

interface ReviewerOperation {
  readonly operation: string;
  readonly phid: string;
}

export interface PhabTransaction {
  readonly id: number;
  readonly phid: string;
  readonly type: string;
  readonly authorPhid: string;
  readonly dateCreated: number;
  readonly fields: {
    readonly operations?: readonly ReviewerOperation[];
    // Populated on `type: 'status'` transactions. Phabricator's status slugs:
    // 'needs-review' | 'accepted' | 'needs-revision' | 'changes-planned' |
    // 'published' | 'abandoned' | 'draft'. 'published' is the landed state.
    readonly old?: string | null;
    readonly new?: string | null;
  };
}

export interface ConduitClient {
  call: (method: string, params: Record<string, unknown>) => Promise<unknown>;
}

// Conduit answered HTTP 200 but reported a failure in error_info. Distinct from
// HTTP-level failures (rate limits, outages) so fetchPhabSamples can skip the one
// revision Phabricator cannot render without also swallowing an outage.
export class ConduitApiError extends Error {
  override readonly name = 'ConduitApiError';
}

const REVIEWER_ACTION_TYPES = new Set(['accept', 'request-changes', 'reject', 'comment', 'inline']);
const REVIEWER_ADD_OPS = new Set(['add', 'request']);

const toIso = (unixSeconds: number): IsoTimestamp =>
  asIsoTimestamp(new Date(unixSeconds * 1000).toISOString());

// One landing per revision that reached the published status. Callers pass
// the revision's createdAt (unix seconds) since the revision.search response
// carries `dateCreated` at a different layer. Returns null when the revision
// never lands — open, accepted-but-unlanded, abandoned, and draft all map to
// null. If the revision re-opens and re-closes, the earliest close
// transaction wins (matches "when did this first land?").
//
// Phabricator surfaces landings via a dedicated 'close' transaction, not a
// 'status' transition with fields.new === 'published'. An early iteration of
// this extractor watched for the latter and found zero landings in a 45-day
// backfill of 411 revisions — the fix is to match the type that Phab
// actually emits. 'abandon' is similarly its own type (not handled here;
// abandoned revisions simply never emit a close and return null).
export const extractLandingFromTransactions = (
  revision: PhabRevision,
  transactions: readonly PhabTransaction[],
  loginByPhid: ReadonlyMap<string, string>,
  createdAtUnixSeconds: number,
  // When `allowedAuthorPhids` is set, a revision whose author is not in the
  // set returns null — the landing is scoped to team-authored revisions
  // only, matching the author + reviewer gate on sample extraction.
  options: { readonly allowedAuthorPhids?: ReadonlySet<string> } = {},
): PhabLanding | null => {
  const { allowedAuthorPhids } = options;
  if (allowedAuthorPhids !== undefined && !allowedAuthorPhids.has(revision.authorPhid)) {
    return null;
  }
  const ordered = [...transactions].sort((a, b) => a.dateCreated - b.dateCreated);
  const firstPublished = ordered.find((tx) => tx.type === 'close');
  if (firstPublished === undefined) return null;

  let firstReviewerAction: number | undefined;
  let changesRequestedCount = 0;
  for (const tx of ordered) {
    if (tx.authorPhid === revision.authorPhid) continue;
    if (!REVIEWER_ACTION_TYPES.has(tx.type)) continue;
    firstReviewerAction ??= tx.dateCreated;
    if (tx.type === 'request-changes') changesRequestedCount += 1;
  }

  const authorLogin = loginByPhid.get(revision.authorPhid);
  return {
    source: 'phab',
    id: asRevisionPhid(revision.phid),
    revisionId: revision.id,
    ...(authorLogin === undefined ? {} : { author: asReviewerLogin(authorLogin) }),
    createdAt: toIso(createdAtUnixSeconds),
    firstReviewAt: firstReviewerAction === undefined ? null : toIso(firstReviewerAction),
    landedAt: toIso(firstPublished.dateCreated),
    reviewRounds: 1 + changesRequestedCount,
  };
};

export const extractSamplesFromTransactions = (
  revision: PhabRevision,
  transactions: readonly PhabTransaction[],
  loginByPhid: ReadonlyMap<string, string>,
  // `allowedAuthorPhids`, when set, gates the whole revision: if the author
  // is not in the set, no samples or pending entries are emitted — unless one
  // of the team's projects was ever requested as a reviewer, which makes an
  // outside author's patch the team's review (e.g. Herald adding a rotation).
  // `projectMembers` carries reviewer-group memberships: when the team's
  // project tag is requested as a reviewer, an action by any of its members
  // satisfies the project's request and produces a sample attributed to that
  // human. The project's pending entry is suppressed in that case.
  options: {
    readonly allowedReviewerPhids?: ReadonlySet<string>;
    readonly allowedAuthorPhids?: ReadonlySet<string>;
    readonly projectMembers?: ReadonlyMap<string, ReadonlySet<string>>;
  } = {},
): ExtractedTransactions => {
  const { allowedReviewerPhids, allowedAuthorPhids, projectMembers } = options;
  const requestedTeamProject = transactions.some(
    (tx) =>
      tx.type === 'reviewers' &&
      (tx.fields.operations ?? []).some(
        (op) => REVIEWER_ADD_OPS.has(op.operation) && projectMembers?.has(op.phid) === true,
      ),
  );
  if (
    allowedAuthorPhids !== undefined &&
    !allowedAuthorPhids.has(revision.authorPhid) &&
    !requestedTeamProject
  ) {
    return { samples: [], pending: [] };
  }
  // Process transactions chronologically, tracking per-reviewer request windows.
  // A reviewer's "active request" starts on add/request and ends on remove. The
  // sample is the first action that falls inside any active window; a later
  // remove/re-add after that action doesn't produce a second sample.
  const ordered = [...transactions].sort((a, b) => a.dateCreated - b.dateCreated);

  const currentRequestAt = new Map<string, number>();
  const emitted = new Map<string, { requestedAt: number; firstActionAt: number }>();
  // Project requests resolved by a member action. Their PHIDs stay in
  // currentRequestAt (so a later remove can still process), but the pending
  // gate skips them.
  const resolvedProjects = new Set<string>();
  // Subset of resolvedProjects whose resolution was specifically an `accept`
  // transaction (not a comment / inline / request-changes / reject). Drives
  // the acceptedByTeam pending flag — a member commenting on the project's
  // request resolves the team's pending response, but the team has not
  // ACCEPTED, so we don't surface it as "Accepted by us · waiting on others."
  const acceptedProjects = new Set<string>();
  // Review rounds after the first response. The completed sample measures
  // only the first response, but when the author re-requests review (a
  // request-review transaction, usually from a diff update) every reviewer
  // who already responded without accepting is waiting to be asked again.
  // reRequestedAt holds the earliest unanswered re-request per reviewer and
  // feeds pending only, never a second sample. Accepts are excluded because
  // Phab keeps them on the reviewer row across diff updates.
  const lastActionType = new Map<string, string>();
  const reRequestedAt = new Map<string, number>();

  for (const tx of ordered) {
    if (tx.type === 'reviewers') {
      for (const op of tx.fields.operations ?? []) {
        if (op.phid === revision.authorPhid) continue;
        if (allowedReviewerPhids !== undefined && !allowedReviewerPhids.has(op.phid)) continue;
        if (REVIEWER_ADD_OPS.has(op.operation)) {
          currentRequestAt.set(op.phid, tx.dateCreated);
        } else if (op.operation === 'remove') {
          currentRequestAt.delete(op.phid);
          resolvedProjects.delete(op.phid);
          reRequestedAt.delete(op.phid);
        }
      }
      continue;
    }
    if (tx.type === 'request-review') {
      for (const [reviewerPhid, actionType] of lastActionType) {
        if (actionType === 'accept' || reRequestedAt.has(reviewerPhid)) continue;
        reRequestedAt.set(reviewerPhid, tx.dateCreated);
      }
      continue;
    }
    if (!REVIEWER_ACTION_TYPES.has(tx.type)) continue;
    if (tx.authorPhid === revision.authorPhid) continue;
    // Project-membership bookkeeping runs unconditionally — separate from
    // the actor's sample emission. A reviewer who comments early sets their
    // own emitted slot from that first action, but a *later* accept by the
    // same member must still promote the project to acceptedByTeam.
    // Capture projectRequestedAt for the actor as a side product so we
    // don't have to re-walk the map below.
    let projectRequestedAtForActor: number | undefined;
    if (projectMembers !== undefined) {
      for (const [requestedPhid, projectRequestedAt] of currentRequestAt) {
        const members = projectMembers.get(requestedPhid);
        if (members?.has(tx.authorPhid) !== true) continue;
        resolvedProjects.add(requestedPhid);
        if (tx.type === 'accept') acceptedProjects.add(requestedPhid);
        projectRequestedAtForActor ??= projectRequestedAt;
      }
    }
    if (!emitted.has(tx.authorPhid)) {
      const requestedAt = currentRequestAt.get(tx.authorPhid) ?? projectRequestedAtForActor;
      if (requestedAt === undefined) continue;
      emitted.set(tx.authorPhid, { requestedAt, firstActionAt: tx.dateCreated });
    }
    lastActionType.set(tx.authorPhid, tx.type);
    reRequestedAt.delete(tx.authorPhid);
  }

  const samples: PhabSample[] = [];
  const authorLogin = loginByPhid.get(revision.authorPhid);
  for (const [reviewerPhid, { requestedAt, firstActionAt }] of emitted) {
    const login = loginByPhid.get(reviewerPhid);
    if (login === undefined) continue;
    samples.push({
      source: 'phab',
      id: asRevisionPhid(revision.phid),
      revisionId: revision.id,
      ...(authorLogin === undefined ? {} : { author: asReviewerLogin(authorLogin) }),
      reviewer: asReviewerLogin(login),
      requestedAt: toIso(requestedAt),
      firstActionAt: toIso(firstActionAt),
    });
  }

  // Pending = reviewers still in an active request window at end of timeline
  // who didn't emit a completed sample, or who did but have an unanswered
  // re-request since. Reviewers whose phid has no login
  // mapping are dropped (same rule applied to completed samples above).
  // Skip the whole block when the reviewer is not the one blocking:
  // - terminal statuses (abandoned / published / draft / accepted) — the
  //   request is no longer actionable;
  // - changes-planned — the author acknowledged they'll update the diff;
  // - needs-revision — a reviewer requested changes; ball is with the author.
  // In all of these cases keeping the entry in pending would strand the
  // reviewer in the overdue list. undefined status falls through as "open"
  // for legacy fixtures that build PhabRevision without going through
  // fetchRevisions. Mirrors the GitHub gate in 78b1ecb.
  //
  // Project tags whose pending request was specifically *accepted* by a
  // member (acceptedProjects) emit a pending entry flagged with
  // acceptedByTeam: true so the UI can demote them into the
  // "accepted by us, waiting on others" sub-list. Projects resolved by a
  // softer member action (comment / inline / request-changes / reject) are
  // still dropped from pending — the team responded but did not accept,
  // and surfacing them as either "regular pending" or "accepted by us"
  // would misrepresent reality. The acceptedByTeam flag is only meaningful
  // while the revision is in needs-review: if Phab moved it to
  // accepted/published, the gate above short-circuits pending emission
  // entirely.
  const pending: PhabPendingSample[] = [];
  const reviewerIsBlocking =
    revision.status === undefined || PENDING_BLOCKING_STATUSES.has(revision.status);
  if (reviewerIsBlocking) {
    for (const [reviewerPhid, requestedAt] of currentRequestAt) {
      const reRequested = reRequestedAt.get(reviewerPhid);
      if (emitted.has(reviewerPhid) && reRequested === undefined) continue;
      const acceptedByTeam = acceptedProjects.has(reviewerPhid);
      if (resolvedProjects.has(reviewerPhid) && !acceptedByTeam) continue;
      const login = loginByPhid.get(reviewerPhid);
      if (login === undefined) continue;
      pending.push({
        source: 'phab',
        id: asRevisionPhid(revision.phid),
        revisionId: revision.id,
        ...(authorLogin === undefined ? {} : { author: asReviewerLogin(authorLogin) }),
        reviewer: asReviewerLogin(login),
        requestedAt: toIso(reRequested ?? requestedAt),
        ...(acceptedByTeam ? { acceptedByTeam: true } : {}),
      });
    }
  }

  return { samples, pending };
};

const projectSearchSchema = z.object({
  data: z.array(
    z.object({
      phid: z.string(),
      // Phab returns the project's canonical slug at fields.slug. The
      // `slugs` attachment exists but covers only secondary/historical
      // slugs and is empty for most projects, so it's not what we want.
      fields: z.object({ slug: z.string().nullable().optional() }).optional(),
      attachments: z
        .object({
          members: z
            .object({
              members: z.array(z.object({ phid: z.string() })),
            })
            .optional(),
        })
        .optional(),
    }),
  ),
});

const revisionSearchSchema = z.object({
  data: z.array(
    z.object({
      id: z.number(),
      phid: z.string(),
      fields: z.object({
        authorPHID: z.string(),
        dateCreated: z.number().optional(),
        dateModified: z.number(),
        // Phab's differential.revision.search always returns this, but legacy
        // test fixtures omit it. Optional + z.string() for the inner slug
        // keeps old fixtures parsing and fails-open on any new Phab status
        // (the pending gate checks membership in PENDING_BLOCKING_STATUSES, so
        // unknown slugs are correctly treated as non-blocking — the safe default).
        status: z.object({ value: z.string() }).optional(),
      }),
    }),
  ),
  cursor: z.object({ after: z.string().nullable() }),
});

const transactionSchema = z.object({
  id: z.number(),
  phid: z.string(),
  type: z
    .string()
    .nullable()
    .transform((value) => value ?? ''),
  authorPHID: z
    .string()
    .nullable()
    .transform((value) => value ?? ''),
  dateCreated: z.number(),
  fields: z
    .object({
      operations: z
        .array(
          z.object({
            operation: z.string(),
            phid: z.string(),
          }),
        )
        .optional(),
      // Status-change transactions carry `old`/`new` as status slugs. Other
      // transaction types reuse the same field names for unrelated payloads
      // (objects, nulls); fall back to null on any non-string value instead
      // of failing the whole page.
      old: z
        .union([z.string(), z.null(), z.unknown().transform(() => null)])
        .optional()
        .transform((v) => (typeof v === 'string' ? v : null)),
      new: z
        .union([z.string(), z.null(), z.unknown().transform(() => null)])
        .optional()
        .transform((v) => (typeof v === 'string' ? v : null)),
    })
    .passthrough(),
});

const transactionSearchSchema = z.object({
  data: z.array(transactionSchema),
  cursor: z.object({ after: z.string().nullable() }),
});

const userSearchSchema = z.object({
  data: z.array(
    z.object({
      phid: z.string(),
      fields: z.object({ username: z.string() }),
    }),
  ),
  // Phab returns a cursor on every search response. Tolerate its absence so
  // existing stubs that elide it keep parsing, but follow `after` when present.
  cursor: z.object({ after: z.string().nullable() }).optional(),
});

export const lookupProjectMembers = async (
  client: ConduitClient,
  slugs: readonly string[],
): Promise<{
  projectPhids: string[];
  memberPhids: string[];
  // Project PHID → first slug returned by Phab. Used to surface a
  // reviewer-group project under its slug in pending samples and the
  // teamLogins set.
  projectSlugByPhid: Map<string, string>;
  // Project PHID → set of human member PHIDs. Threaded into extraction so
  // that an action by any project member resolves the project's pending
  // request.
  projectMembers: Map<string, Set<string>>;
}> => {
  const raw = await client.call('project.search', {
    constraints: { slugs: [...slugs] },
    attachments: { members: true },
  });
  const parsed = projectSearchSchema.parse(raw);
  const projectPhids = parsed.data.map((entry) => entry.phid);
  const uniqueMembers = new Set<string>();
  const projectSlugByPhid = new Map<string, string>();
  const projectMembers = new Map<string, Set<string>>();
  for (const entry of parsed.data) {
    const members = new Set<string>();
    for (const member of entry.attachments?.members?.members ?? []) {
      uniqueMembers.add(member.phid);
      members.add(member.phid);
    }
    projectMembers.set(entry.phid, members);
    const slug = entry.fields?.slug;
    if (slug !== undefined && slug !== null) projectSlugByPhid.set(entry.phid, slug);
  }
  return { projectPhids, memberPhids: [...uniqueMembers], projectSlugByPhid, projectMembers };
};

// Phab revision statuses that are still open (not abandoned/published/draft/
// accepted). Used by the open-state revision-search query so we keep pulling
// in transactions from revisions currently paused on the author —
// changes-planned and needs-revision can still receive a follow-up
// accept / request-changes / close from a reviewer, which closes out a
// completed sample or landing. Narrower than the pending-emission gate
// (see PENDING_BLOCKING_STATUSES) on purpose. The open-state query is
// bounded by OPEN_REVISION_LOOKBACK_DAYS so we don't pull every
// long-abandoned open revision on the account — each revision costs a
// transaction.search call, which is where Phab's per-session rate limit
// bites.
const OPEN_REVISION_STATUSES: ReadonlySet<string> = new Set([
  'needs-review',
  'changes-planned',
  'needs-revision',
]);
// Statuses where the reviewer is actually the one blocking progress. Used
// only by the pending-emission gate in extractSamplesFromTransactions.
// needs-review is the sole blocking status: in changes-planned the author
// acknowledged they'll update the diff, and in needs-revision a reviewer
// requested changes so the ball is with the author. Emitting pending in
// either case would strand the reviewer in the overdue list until the
// author acts.
const PENDING_BLOCKING_STATUSES: ReadonlySet<string> = new Set(['needs-review']);
const OPEN_REVISION_LOOKBACK_DAYS = 90;
// Past this many faulting revisions in one run the problem is Phabricator, not a
// bad revision, and failing beats publishing a snapshot with most of it missing.
const MAX_SKIPPED_REVISIONS = 5;

const fetchRevisions = async (
  client: ConduitClient,
  constraints: Record<string, unknown>,
): Promise<PhabRevision[]> => {
  const revisions: PhabRevision[] = [];
  const seen = new Set<string>();
  let after: string | null = null;
  do {
    const params: Record<string, unknown> = {
      constraints,
      order: 'newest',
    };
    if (after !== null) params.after = after;
    const raw = await client.call('differential.revision.search', params);
    const parsed = revisionSearchSchema.parse(raw);
    for (const item of parsed.data) {
      if (seen.has(item.phid)) continue;
      seen.add(item.phid);
      revisions.push({
        id: item.id,
        phid: item.phid,
        authorPhid: item.fields.authorPHID,
        dateModified: item.fields.dateModified,
        ...(item.fields.dateCreated === undefined ? {} : { dateCreated: item.fields.dateCreated }),
        ...(item.fields.status === undefined ? {} : { status: item.fields.status.value }),
      });
    }
    after = parsed.cursor.after;
  } while (after !== null);
  return revisions;
};

const TRANSACTION_PAGE_LIMIT = 100;

const fetchTransactions = async (
  client: ConduitClient,
  revisionPhid: string,
): Promise<PhabTransaction[]> => {
  const transactions: PhabTransaction[] = [];
  let after: string | null = null;
  do {
    const params: Record<string, unknown> = {
      objectIdentifier: revisionPhid,
      limit: TRANSACTION_PAGE_LIMIT,
    };
    if (after !== null) params.after = after;
    const raw = await client.call('transaction.search', params);
    const parsed = transactionSearchSchema.parse(raw);
    for (const item of parsed.data) {
      // Preserve operations (reviewer add/remove) and old/new (status
      // transitions). The latter are required by extractLandingFromTransactions
      // to detect status→published. Dropping them here was the reason zero
      // phab landings showed up in the first 45-day backfill.
      transactions.push({
        id: item.id,
        phid: item.phid,
        type: item.type,
        authorPhid: item.authorPHID,
        dateCreated: item.dateCreated,
        fields: {
          ...(item.fields.operations === undefined ? {} : { operations: item.fields.operations }),
          ...(item.fields.old === null ? {} : { old: item.fields.old }),
          ...(item.fields.new === null ? {} : { new: item.fields.new }),
        },
      });
    }
    after = parsed.cursor.after;
  } while (after !== null);
  return transactions;
};

// Phab's search endpoints cap a single `phids` constraint at ~100 and
// paginate the response with cursor.after at a default page size of 100.
// Miss either and results silently drop. Shared so every `phids`-keyed
// search (user.search, differential.revision.search, etc.) gets it right.
export const PHID_SEARCH_CHUNK_SIZE = 100;

export const paginatePhidSearch = async <T>(
  client: ConduitClient,
  method: string,
  phids: readonly string[],
  parsePage: (raw: unknown) => { readonly rows: readonly T[]; readonly after: string | null },
): Promise<T[]> => {
  const out: T[] = [];
  if (phids.length === 0) return out;
  for (let start = 0; start < phids.length; start += PHID_SEARCH_CHUNK_SIZE) {
    const batch = phids.slice(start, start + PHID_SEARCH_CHUNK_SIZE);
    let after: string | null = null;
    do {
      const params: Record<string, unknown> = { constraints: { phids: batch } };
      if (after !== null) params.after = after;
      const raw = await client.call(method, params);
      const page = parsePage(raw);
      out.push(...page.rows);
      after = page.after;
    } while (after !== null);
  }
  return out;
};

export const resolveLogins = async (
  client: ConduitClient,
  phids: readonly string[],
): Promise<Map<string, string>> => {
  const users = await paginatePhidSearch(client, 'user.search', phids, (raw) => {
    const parsed = userSearchSchema.parse(raw);
    return { rows: parsed.data, after: parsed.cursor?.after ?? null };
  });
  const byPhid = new Map<string, string>();
  for (const entry of users) {
    byPhid.set(entry.phid, entry.fields.username);
  }
  return byPhid;
};

export interface PhabResumeCache {
  // Unix seconds. A cached revision's transactions are reused only when the
  // revision's dateModified is <= this value — otherwise we re-fetch.
  readonly createdAt: number;
  readonly transactionsByRevisionPhid: ReadonlyMap<string, readonly PhabTransaction[]>;
}

export const fetchPhabSamples = async (params: {
  readonly client: ConduitClient;
  readonly projectSlugs: readonly string[];
  readonly lookbackDays: number;
  readonly now?: Date;
  readonly resumeCache?: PhabResumeCache;
  readonly onRevisionTransactions?: (
    phid: string,
    transactions: readonly PhabTransaction[],
  ) => void | Promise<void>;
  // Fires once per revision in the deduped recent+open set, regardless of
  // whether transactions were served from resumeCache or freshly fetched.
  // Gives observers a cadence tick for progress reporting even during
  // cache-heavy runs where onRevisionTransactions stays quiet.
  readonly onRevisionProcessed?: (args: {
    readonly phid: string;
    readonly cached: boolean;
    readonly index: number;
    readonly total: number;
  }) => void | Promise<void>;
  // Upper bound on FRESH transaction.search calls this run (revisions served
  // from resumeCache don't count). Revisions are processed newest-first, so the
  // budget is spent on the most-recently-modified revisions — the ones most
  // likely to carry new reviewer activity. Once the budget is exhausted, any
  // remaining revision that would need a fresh fetch falls back to its (possibly
  // stale) cache entry, or to no transactions if it was never cached. Deferred
  // revisions still appear in revisionPhidsSeen, so their cache survives the
  // caller's prune and a later run finishes them. Undefined means no cap
  // (fetch every uncached revision). See MAX_FRESH_TRANSACTION_FETCHES in
  // collect.ts, kept below the transaction.search cooldown threshold so the
  // 30-minute Phab cooldown never trips in normal operation.
  readonly maxFreshTransactionFetches?: number;
}): Promise<{
  samples: PhabSample[];
  pending: PhabPendingSample[];
  landings: PhabLanding[];
  revisionPhidsSeen: readonly string[];
  // Logins for every member of the resolved project(s). The caller uses this
  // as the authoritative team roster on the Phab side — useful for purging
  // legacy samples/landings by login without a second Conduit round-trip.
  teamLogins: ReadonlySet<string>;
}> => {
  const { client, projectSlugs, lookbackDays } = params;
  const resumeCache = params.resumeCache;
  const onRevisionTransactions = params.onRevisionTransactions;
  const onRevisionProcessed = params.onRevisionProcessed;
  const maxFreshTransactionFetches = params.maxFreshTransactionFetches ?? Infinity;
  const now = params.now ?? new Date();
  const modifiedStart = Math.floor((now.getTime() - lookbackDays * 86_400 * 1000) / 1000);
  const openModifiedStart = Math.floor(
    (now.getTime() - OPEN_REVISION_LOOKBACK_DAYS * 86_400 * 1000) / 1000,
  );

  if (projectSlugs.length === 0) {
    throw new Error('at least one project slug is required');
  }
  const { projectPhids, memberPhids, projectSlugByPhid, projectMembers } =
    await lookupProjectMembers(client, projectSlugs);
  if (projectPhids.length === 0) {
    throw new Error(`no project slugs resolved: ${projectSlugs.join(', ')}`);
  }
  if (memberPhids.length === 0) {
    throw new Error(
      `resolved projects have no members: ${projectSlugs.join(', ')} — is this a reviewer group?`,
    );
  }

  // Reviewer-set covers both individual humans and the project tag itself.
  // Without the project PHIDs, Phab's revision.search misses revisions where
  // the project was added as a reviewer group (the dashboard's primary
  // under-count). With them, we still need projectMembers at extraction time
  // to credit the actual acting human and clear the project's pending entry
  // when one of its members reviews.
  const reviewerSet = [...memberPhids, ...projectPhids];

  // Two independent revision queries, deduped by PHID:
  // 1. Recently-modified revisions (any status) — the follow-up / backfill window.
  //    Needed to resolve stale pending entries into completed samples.
  // 2. Open-status revisions (any modification date) — authoritative current
  //    pending state. Catches stale-but-still-open revisions the recent query
  //    would miss.
  const recentRevisions = await fetchRevisions(client, {
    reviewerPHIDs: reviewerSet,
    modifiedStart,
  });
  const openRevisions = await fetchRevisions(client, {
    reviewerPHIDs: reviewerSet,
    statuses: [...OPEN_REVISION_STATUSES],
    modifiedStart: openModifiedStart,
  });
  const revisionsByPhid = new Map<string, PhabRevision>();
  for (const rev of [...recentRevisions, ...openRevisions]) {
    revisionsByPhid.set(rev.phid, rev);
  }
  // Newest-first so a bounded fresh-fetch budget (maxFreshTransactionFetches) is
  // spent on the most-recently-modified revisions. Stable for equal timestamps.
  const revisions = [...revisionsByPhid.values()].sort((a, b) => b.dateModified - a.dateModified);
  // Reviewer-side gate: humans (for direct attribution) plus project PHIDs
  // (for reviewer-group attribution via projectMembers).
  // Author-side gate: humans only — projects don't author revisions, so
  // including them here would be a no-op semantically and confusing to read.
  const allowedReviewerPhids = new Set(reviewerSet);
  const allowedAuthorPhids = new Set(memberPhids);

  const transactionsByRevision = new Map<string, readonly PhabTransaction[]>();
  const userPhids = new Set<string>();
  // Resolve every team member's login, even ones who never authored or
  // reviewed anything in this window — the returned teamLogins set is the
  // caller's only way to purge legacy rows without a second Conduit round-trip.
  for (const phid of memberPhids) userPhids.add(phid);
  const revisionsTotal = revisions.length;
  let freshFetchCount = 0;
  const skippedPhids = new Set<string>();
  for (const [revisionIndex, rev] of revisions.entries()) {
    userPhids.add(rev.authorPhid);
    const cached = resumeCache?.transactionsByRevisionPhid.get(rev.phid);
    const canReuseCache =
      cached !== undefined && rev.dateModified <= (resumeCache?.createdAt ?? -Infinity);
    let transactions: readonly PhabTransaction[];
    let servedFromCache: boolean;
    if (canReuseCache) {
      transactions = cached;
      servedFromCache = true;
    } else if (freshFetchCount < maxFreshTransactionFetches) {
      freshFetchCount += 1;
      let fetched: readonly PhabTransaction[] | undefined;
      try {
        fetched = await fetchTransactions(client, rev.phid);
      } catch (error: unknown) {
        if (!(error instanceof ConduitApiError) || skippedPhids.size >= MAX_SKIPPED_REVISIONS) {
          throw error;
        }
        skippedPhids.add(rev.phid);
        process.stderr.write(
          `skipping D${rev.id.toString()} (${rev.phid}) this run: ${error.message}\n`,
        );
      }
      transactions = fetched ?? cached ?? [];
      servedFromCache = fetched === undefined;
      if (fetched !== undefined && onRevisionTransactions !== undefined) {
        await onRevisionTransactions(rev.phid, fetched);
      }
    } else {
      // Fresh-fetch budget exhausted: carry forward the (possibly stale) cache
      // entry rather than spend a transaction.search we don't have budget for.
      // Falls back to empty when this revision was never cached — a future run
      // (its phid stays in revisionPhidsSeen, so the cache isn't pruned) will
      // pick it up once the budget reaches it.
      transactions = cached ?? [];
      servedFromCache = true;
    }
    transactionsByRevision.set(rev.phid, transactions);
    if (onRevisionProcessed !== undefined) {
      await onRevisionProcessed({
        phid: rev.phid,
        cached: servedFromCache,
        index: revisionIndex,
        total: revisionsTotal,
      });
    }
    for (const tx of transactions) {
      userPhids.add(tx.authorPhid);
      for (const op of tx.fields.operations ?? []) {
        userPhids.add(op.phid);
      }
    }
  }

  // user.search rejects non-USER PHIDs, so strip out any project PHIDs that
  // landed in userPhids via reviewer-op operations (the reviewer-group case)
  // before calling it.
  const onlyUserPhids = [...userPhids].filter((phid) => phid.startsWith('PHID-USER-'));
  const userLoginByPhid = await resolveLogins(client, onlyUserPhids);
  // Merge project slugs into the same login map so pending-emission can
  // resolve a project PHID's display name without a separate lookup.
  const loginByPhid = new Map<string, string>(userLoginByPhid);
  for (const [phid, slug] of projectSlugByPhid) loginByPhid.set(phid, slug);

  const samples: PhabSample[] = [];
  const pending: PhabPendingSample[] = [];
  const landings: PhabLanding[] = [];
  for (const rev of revisions) {
    const txs = transactionsByRevision.get(rev.phid) ?? [];
    const extracted = extractSamplesFromTransactions(rev, txs, loginByPhid, {
      allowedReviewerPhids,
      allowedAuthorPhids,
      projectMembers,
    });
    samples.push(...extracted.samples);
    pending.push(...extracted.pending);
    // Landings need the revision's own dateCreated; skip if the API didn't
    // return it (very old revisions have been observed missing this field in
    // the wild). The rest of the metrics still populate fine without them.
    if (rev.dateCreated !== undefined) {
      const landing = extractLandingFromTransactions(rev, txs, loginByPhid, rev.dateCreated, {
        allowedAuthorPhids,
      });
      if (landing !== null) landings.push(landing);
    }
  }

  const teamLogins = new Set<string>();
  for (const phid of memberPhids) {
    const login = loginByPhid.get(phid);
    if (login !== undefined) teamLogins.add(login);
  }
  // Include the project slug too — it's a legitimate "reviewer" value on
  // pending samples emitted via the reviewer-group path, and the legacy-row
  // purge in collect.ts looks up roster membership by exact string match.
  for (const slug of projectSlugByPhid.values()) teamLogins.add(slug);
  return {
    samples,
    pending,
    landings,
    // Skipped revisions are left out so the caller prunes their cache entry.
    // Keeping it would let the next run's newer createdAt pass it off as current.
    revisionPhidsSeen: revisions.map((r) => r.phid).filter((phid) => !skippedPhids.has(phid)),
    teamLogins,
  };
};

const flattenParams = (value: unknown, prefix: string, body: URLSearchParams): void => {
  if (value === null || value === undefined) return;
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      flattenParams(item, `${prefix}[${index.toString()}]`, body);
    }
    return;
  }
  if (typeof value === 'object') {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      const nextPrefix = prefix === '' ? key : `${prefix}[${key}]`;
      flattenParams(nested, nextPrefix, body);
    }
    return;
  }
  if (typeof value === 'string') {
    body.append(prefix, value);
  } else if (typeof value === 'number' || typeof value === 'boolean') {
    body.append(prefix, value.toString());
  }
};

const DEFAULT_MAX_RETRIES = 10;
const DEFAULT_BACKOFF_MS = 2000;
const MAX_BACKOFF_MS = 180_000;
const DEFAULT_MIN_INTERVAL_MS = 5000;

const parseRetryAfter = (header: string | null): number | null => {
  if (header === null) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const dateMs = Date.parse(header);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now());
  return null;
};

export interface MethodCooldown {
  readonly method: string;
  readonly every: number;
  readonly cooldownMs: number;
}

export const createConduitClient = (options: {
  readonly endpoint: string;
  readonly apiToken: string;
  readonly fetchFn?: typeof fetch;
  readonly sleepFn?: (ms: number) => Promise<void>;
  readonly maxRetries?: number;
  readonly minIntervalMs?: number;
  readonly nowFn?: () => number;
  readonly methodCooldowns?: readonly MethodCooldown[];
}): ConduitClient => {
  const { endpoint, apiToken } = options;
  const fetchFn = options.fetchFn ?? fetch;
  const sleepFn =
    options.sleepFn ??
    ((ms: number): Promise<void> =>
      new Promise((resolve) => {
        setTimeout(resolve, ms);
      }));
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const minIntervalMs = options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
  const nowFn = options.nowFn ?? Date.now;
  const methodCooldowns = options.methodCooldowns ?? [];
  const callCountByMethod = new Map<string, number>();
  let lastCallAt = Number.NEGATIVE_INFINITY;
  return {
    call: async (method, params) => {
      const body = new URLSearchParams();
      body.set('api.token', apiToken);
      flattenParams(params, '', body);
      const priorCount = callCountByMethod.get(method) ?? 0;
      const cooldown = methodCooldowns.find((entry) => entry.method === method);
      if (cooldown !== undefined && priorCount > 0 && priorCount % cooldown.every === 0) {
        // Pause ahead of the Nth+1 call — Phab's opaque per-endpoint limiter
        // caps us around this many transaction.search calls per session, so
        // we cede the budget voluntarily instead of eating another 429.
        await sleepFn(cooldown.cooldownMs);
      }
      const sinceLast = nowFn() - lastCallAt;
      if (sinceLast < minIntervalMs) {
        await sleepFn(minIntervalMs - sinceLast);
      }
      for (let attempt = 0; ; attempt += 1) {
        lastCallAt = nowFn();
        const response = await fetchFn(`${endpoint}/${method}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body,
        });
        if ((response.status === 429 || response.status === 503) && attempt < maxRetries) {
          // Phab's 503s send Retry-After: 0, which would spend every retry at once.
          const retryAfter =
            response.status === 503 ? null : parseRetryAfter(response.headers.get('Retry-After'));
          const fallback = Math.min(DEFAULT_BACKOFF_MS * 2 ** attempt, MAX_BACKOFF_MS);
          await sleepFn(retryAfter ?? fallback);
          continue;
        }
        if (!response.ok) {
          const retryAfterHeader = response.headers.get('Retry-After');
          let bodyText = '';
          try {
            const rawBody = await response.text();
            bodyText = rawBody.slice(0, 500);
          } catch {
            // Body already consumed or unreadable — keep empty snippet.
          }
          const parts = [`Conduit ${method} failed with status ${String(response.status)}`];
          if (retryAfterHeader !== null) parts.push(`Retry-After=${retryAfterHeader}`);
          const snippet = bodyText.replaceAll(/\s+/g, ' ').trim();
          if (snippet.length > 0) parts.push(`body="${snippet}"`);
          throw new Error(parts.join('; '));
        }
        const json = (await response.json()) as { result?: unknown; error_info?: string | null };
        if (json.error_info !== undefined && json.error_info !== null) {
          throw new ConduitApiError(`Conduit ${method} error: ${json.error_info}`);
        }
        callCountByMethod.set(method, priorCount + 1);
        return json.result;
      }
    },
  };
};
