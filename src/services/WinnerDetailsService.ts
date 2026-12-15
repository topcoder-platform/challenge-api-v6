import axios from "axios";

const config = require("config");
const logger = require("../common/logger");

const PAGE_SIZE = 100;
const trackFields = {
  develop: "DEVELOP",
  development: "DEVELOP",
  design: "DESIGN",
  datascience: "DATA_SCIENCE",
  qa: "QA",
  qualityassurance: "QA",
};

function token(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function numeric(value) {
  if (value == null || value === "") return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

// Optional enrichments have independent permissions. Keep visible placements when a
// source is unavailable and log only the source and status, never request headers.
async function optional<T>(source: string, fetch: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await fetch();
  } catch (error) {
    const status = error.response?.status;
    if (![401, 403, 404].includes(status)) {
      logger.warn(`Winner details: ${source} unavailable (${status ?? "network error"})`);
    }
    return fallback;
  }
}

async function loadMembers(ids: string[]) {
  const members = new Map<string, any>();
  for (let i = 0; i < ids.length; i += PAGE_SIZE) {
    const batch = ids.slice(i, i + PAGE_SIZE);
    const rows = await optional(
      "members",
      async () => {
        const res = await axios.get(config.MEMBERS_API_URL, {
          timeout: 5000,
          params: {
            userIds: JSON.stringify(batch),
            fields: "userId,handle,photoURL,maxRating,stats",
            perPage: batch.length,
          },
        });
        return res.data;
      },
      [],
    );
    for (const row of rows) members.set(String(row.userId), row);
  }
  return members;
}

async function* reviewPages(base, resource, challengeId, headers, params = {}) {
  for (let page = 1; ; page++) {
    const { data } = await axios.get(`${base}/${resource}`, {
      headers,
      timeout: 5000,
      params: { challengeId, page, perPage: PAGE_SIZE, ...params },
    });
    const items = Array.isArray(data) ? data : (data.data ?? data.result?.content ?? []);
    yield items;
    const meta = data.meta ?? data.result?.metadata ?? {};
    const totalPages =
      meta.totalPages ??
      Math.ceil((meta.totalCount ?? meta.total ?? items.length) / (meta.perPage || PAGE_SIZE));
    if (!items.length || page >= totalPages) return;
  }
}

async function collectPages(pages: AsyncIterable<any[]>) {
  const rows = [];
  for await (const page of pages) rows.push(...page);
  return rows;
}

/** The list is newest first. Stop paging once every winner has their latest visible attempt. */
async function latestWinnerSubmissions(base, id, headers, ids: Set<string>) {
  const latest = new Map<string, any>();
  const pages = reviewPages(base, "submissions", id, headers, {
    isLatest: true,
    sortBy: "submittedDate",
    orderBy: "desc",
  });
  for await (const page of pages) {
    for (const row of page) {
      const userId = String(row.memberId);
      if (ids.has(userId) && row.isLatest !== false && !latest.has(userId)) latest.set(userId, row);
    }
    if (latest.size === ids.size) break;
  }
  return latest;
}

function latestFinal(rows) {
  let latest;
  let timestamp = -Infinity;
  for (const row of rows) {
    const meta = row.metadata ?? {};
    const phase = token(meta.testProcess ?? meta.testType ?? meta.stage);
    const type = token(row.type);
    if (phase === "example" || type === "example" || row.isExample || row.is_example) continue;
    if (!["system", "final"].includes(phase) && type !== "final" && !row.isFinal && !row.is_final)
      continue;
    const date = Date.parse(row.reviewedDate ?? row.createdAt ?? row.created ?? row.updatedAt) || 0;
    if (date >= timestamp) {
      latest = row;
      timestamp = date;
    }
  }
  return latest;
}

const pending = ["pending", "running", "processing", "inprogress"];

function settledScore(row) {
  const meta = row?.metadata ?? {};
  const status = token(meta.testStatus ?? meta.testProgressDetails?.status);
  if ([...pending, "canceled", "cancelled"].includes(status)) return undefined;
  const progress = numeric(meta.testProgress ?? meta.testProgressDetails?.progress);
  const failed = status.startsWith("failed") || ["error", "aifailedreview"].includes(status);
  if (!failed && progress !== undefined && (progress <= 1 ? progress * 100 : progress) < 100)
    return undefined;
  return numeric(row?.aggregateScore);
}

function submissionScore(submission) {
  if (!submission) return undefined;
  const final = latestFinal([
    ...(submission.reviewSummation ?? []),
    ...(submission.reviewSummations ?? []),
  ]);
  if (final) return settledScore(final);
  const reviews = submission.review ?? [];
  if (reviews.some((r) => pending.includes(token(r.status)))) return undefined;
  const scores = reviews
    .map((r) => numeric(r.finalScore ?? r.score))
    .filter((s) => s !== undefined);
  return (
    numeric(submission.finalScore) ??
    numeric(submission.aiDecisionScore) ??
    (scores.length ? scores.reduce((sum, score) => sum + score, 0) / scores.length : undefined)
  );
}

function marathon(challenge) {
  return (
    [challenge.type?.name ?? challenge.type, ...(challenge.tags ?? [])].some((t) =>
      ["mm", "marathonmatch"].includes(token(t)),
    ) || challenge.type?.id?.toLowerCase() === "929bc408-9cf2-4b3e-ba71-adfbf693046c"
  );
}

async function loadScores(challenge, authorization, ids: Set<string>) {
  const isMarathon = marathon(challenge);
  const phases = challenge.phases ?? [];
  const submissionsOpen = phases.some(
    (p) =>
      p.isOpen && ["Submission", "Checkpoint Submission", "Topgear Submission"].includes(p.name),
  );
  if (!authorization || (isMarathon ? submissionsOpen : token(challenge.status) !== "completed")) {
    return { visible: false, byPlacement: new Map<string, number>() };
  }

  const base = config.REVIEWS_API_URL.replace(/\/+$/, "") + "/v6";
  const headers = { Authorization: authorization };
  const id = challenge.id;
  const [results, sums, latest, mode] = await Promise.all([
    optional(
      "project results",
      () => collectPages(reviewPages(base, "projectResult", id, headers)),
      [],
    ),
    optional(
      "review summations",
      () => collectPages(reviewPages(base, "reviewSummations", id, headers)),
      [],
    ),
    optional("submissions", () => latestWinnerSubmissions(base, id, headers, ids), new Map()),
    optional(
      "AI review config",
      async () =>
        (
          await axios.get(`${base}/ai-review/configs/${encodeURIComponent(id)}`, {
            headers,
            timeout: 5000,
          })
        ).data.mode,
      undefined,
    ),
  ]);
  const byResult = new Map(results.map((r) => [`${r.userId}/${r.placement}`, r] as const));
  const byMember = new Map<string, any[]>();
  for (const row of sums) {
    for (const userId of new Set([String(row.submitterId), String(row.memberId)])) {
      if (!ids.has(userId)) continue;
      if (!byMember.has(userId)) byMember.set(userId, []);
      byMember.get(userId).push(row);
    }
  }
  const byPlacement = new Map<string, number>();
  for (const winner of challenge.winners) {
    const userId = String(winner.userId);
    const key = `${userId}/${winner.placement}` as const;
    const submission = latest.get(userId);
    const result = byResult.get(key);
    const aiScore =
      mode === "AI_ONLY" &&
      submission &&
      (!result?.submissionId || result.submissionId === submission.id)
        ? numeric(submission.finalScore)
        : undefined;
    const score =
      aiScore ??
      settledScore(latestFinal(byMember.get(userId) ?? [])) ??
      numeric(result?.finalScore) ??
      submissionScore(submission);
    if (score !== undefined) byPlacement.set(key, score);
  }
  const visible =
    !isMarathon ||
    phases.some(
      (p) => p.name === "Review" && !p.isOpen && Date.parse(p.scheduledStartDate) < Date.now(),
    ) ||
    byPlacement.size > 0 ||
    sums.some((s) => numeric(s.aggregateScore) !== undefined) ||
    results.some((r) => numeric(r.finalScore) !== undefined);
  return { visible, byPlacement };
}

/** Enrich the authorized placement rows and omit all private review and submission records. */
export async function winnerDetails(challenge, authorization?: string) {
  const context = { status: challenge.status, track: challenge.track?.name ?? challenge.track };
  const winners = challenge.winners ?? [];
  if (!winners.length) return { ...context, showFinalScores: false, winners: [] };
  const ids = new Set<string>(winners.map((w) => String(w.userId)));
  const [profiles, scores] = await Promise.all([
    loadMembers([...ids]),
    loadScores(challenge, authorization, ids),
  ]);
  const track = token(challenge.track?.name ?? challenge.track?.track ?? challenge.track);
  const prizes = challenge.prizeSets?.find((set) => token(set.type) === "placement")?.prizes ?? [];
  return {
    ...context,
    showFinalScores: scores.visible,
    winners: winners.map((w) => {
      const userId = String(w.userId);
      const member = profiles.get(userId);
      const stats = member?.stats?.[0];
      const trackStats = ["ai", "artificialintelligence"].includes(track)
        ? (stats?.AI_ENGINEERING ?? stats?.AI_ENGINEER ?? stats?.AI)
        : stats?.[trackFields[track]];
      const prize = prizes[w.placement - 1];
      return {
        userId,
        handle: member?.handle ?? w.handle,
        placement: w.placement,
        photoURL: /^https?:\/\//i.test(member?.photoURL ?? "") ? member.photoURL : undefined,
        rating:
          numeric(member?.maxRating?.rating ?? member?.maxRating) ??
          numeric(stats?.maxRating?.rating),
        wins: numeric(trackStats?.wins) ?? numeric(stats?.wins),
        prize:
          typeof prize?.value === "number" && prize.value >= 0
            ? { type: prize.type, value: prize.value }
            : undefined,
        finalScore: scores.visible ? scores.byPlacement.get(`${userId}/${w.placement}`) : undefined,
      };
    }),
  };
}
