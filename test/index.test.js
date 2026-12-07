import assert from "node:assert/strict";
import { test } from "node:test";

import {
  eventMayCreateSettledDisposition,
  maybeRetryReviewStart,
  reevaluateSiblingsAfterMergedPullRequest,
  reportStatus,
  runScheduledSweep,
  shouldReportStatus,
  sweepOpenPullRequests,
  sweepPendingPullRequests,
} from "../src/index.js";
import { evaluateGate } from "../src/gate.js";
import { pendingReviewKey } from "../src/pending.js";

const settledConfig = { settledDispositionLogins: new Set(["connfy"]) };
const settledSha = "abc123abc123abc123abc123abc123abc123abcd";
const settledBaseSha = "def456def456def456def456def456def456def4";
const advancedBaseSha = "fedcba9876543210fedcba9876543210fedcba98";

function settledCommentEvent({
  user = "connfy",
  type = "User",
  action = "created",
  body = `@review-gate settle ${settledSha} ${settledBaseSha}`,
} = {}) {
  return {
    action,
    issue: { number: 11, pull_request: { url: "x" } },
    comment: { user: { login: user, type }, body },
  };
}

function evaluateSettledDispositionAtBase(baseSha) {
  const request = {
    id: 10,
    user: { login: "reviewer", type: "User" },
    body: "@codex review",
    created_at: "2026-08-02T00:01:00Z",
  };
  const disposition = {
    id: 20,
    user: { login: "connfy", type: "User" },
    body: `@review-gate settle ${settledSha} ${settledBaseSha}`,
    created_at: "2026-08-02T00:03:00Z",
    html_url: "https://github.com/connfy/review-gate/pull/12#issuecomment-20",
  };

  return evaluateGate({
    pr: {
      number: 12,
      draft: false,
      state: "open",
      head: { sha: settledSha },
      base: { sha: baseSha },
    },
    issueComments: [request, disposition],
    reviews: [
      {
        user: { login: "chatgpt-codex-connector[bot]" },
        submitted_at: "2026-08-02T00:02:00Z",
        commit_id: settledSha,
        state: "COMMENTED",
      },
    ],
    timelineEvents: [
      {
        event: "committed",
        sha: settledSha,
        author: { date: "2026-08-02T00:00:00Z" },
      },
      { event: "commented", ...request },
      { event: "commented", ...disposition },
    ],
    config: settledConfig,
  });
}

test("created exact settled-disposition arms the bounded propagation retry", () => {
  assert.equal(
    eventMayCreateSettledDisposition(
      "issue_comment",
      settledCommentEvent(),
      settledConfig,
    ),
    true,
  );
});

test("only a newly created, well-formed, allowlisted human disposition arms the retry", () => {
  const cases = [
    settledCommentEvent({ action: "edited" }),
    settledCommentEvent({ action: "deleted" }),
    settledCommentEvent({ type: "Bot" }),
    settledCommentEvent({ user: "eve" }),
    settledCommentEvent({ body: "@review-gate settle abc123" }),
    settledCommentEvent({ body: `@review-gate settle ${settledSha}` }),
    settledCommentEvent({
      body: `please @review-gate settle ${settledSha} ${settledBaseSha}`,
    }),
    settledCommentEvent({
      body: `@review-gate settle ${settledSha} ${settledBaseSha}\n`,
    }),
  ];
  for (const payload of cases) {
    assert.equal(
      eventMayCreateSettledDisposition("issue_comment", payload, settledConfig),
      false,
    );
  }
  assert.equal(
    eventMayCreateSettledDisposition(
      "pull_request",
      { action: "opened" },
      settledConfig,
    ),
    false,
  );
  assert.equal(
    eventMayCreateSettledDisposition("issue_comment", settledCommentEvent(), {}),
    false,
  );
});

test("merged close reevaluates a same-base sibling and invalidates its stale disposition", async () => {
  const reevaluations = [];
  assert.equal(evaluateSettledDispositionAtBase(settledBaseSha).state, "success");

  const pullRequests = await reevaluateSiblingsAfterMergedPullRequest(
    {
      GITHUB_APP_ID: "app-id",
      GITHUB_APP_PRIVATE_KEY: "private-key",
    },
    "pull_request",
    {
      action: "closed",
      repository: { owner: { login: "connfy" }, name: "review-gate" },
      installation: { id: 42 },
      pull_request: {
        number: 9,
        merged: true,
        base: { ref: "main" },
      },
    },
    { statusContext: "review-gate/codex-clean" },
    {
      getInstallationToken: async () => "installation-token",
      clientFactory: () => ({
        async openPullRequests() {
          return [
            { number: 9, base: { ref: "main" } },
            { number: 12, base: { ref: "main" } },
            { number: 13, base: { ref: "release" } },
          ];
        },
      }),
      evaluateAndReport: async (_env, ref) => {
        reevaluations.push({
          ref,
          result: evaluateSettledDispositionAtBase(advancedBaseSha),
        });
      },
    },
  );

  assert.deepEqual(pullRequests, [12]);
  assert.equal(reevaluations.length, 1);
  assert.equal(reevaluations[0].ref.prNumber, 12);
  assert.equal(reevaluations[0].result.state, "failure");
  assert.equal(reevaluations[0].result.baseSha, advancedBaseSha);
});

test("non-merged close does not trigger sibling reevaluation", async () => {
  const pullRequests = await reevaluateSiblingsAfterMergedPullRequest(
    {},
    "pull_request",
    {
      action: "closed",
      repository: { owner: { login: "connfy" }, name: "review-gate" },
      installation: { id: 42 },
      pull_request: {
        number: 9,
        merged: false,
        base: { ref: "main" },
      },
    },
    {},
    {
      getInstallationToken: async () => {
        throw new Error("unexpected token request");
      },
    },
  );

  assert.deepEqual(pullRequests, []);
});

test("merged close leaves pull requests on a different base untouched", async () => {
  const pullRequests = await reevaluateSiblingsAfterMergedPullRequest(
    {
      GITHUB_APP_ID: "app-id",
      GITHUB_APP_PRIVATE_KEY: "private-key",
    },
    "pull_request",
    {
      action: "closed",
      repository: { owner: { login: "connfy" }, name: "review-gate" },
      installation: { id: 42 },
      pull_request: {
        number: 9,
        merged: true,
        base: { ref: "main" },
      },
    },
    { statusContext: "review-gate/codex-clean" },
    {
      getInstallationToken: async () => "installation-token",
      clientFactory: () => ({
        async openPullRequests() {
          return [{ number: 13, base: { ref: "release" } }];
        },
      }),
      evaluateAndReport: async () => {
        throw new Error("unexpected sibling reevaluation");
      },
    },
  );

  assert.deepEqual(pullRequests, []);
});

test("merged-close sibling reevaluation is sequential", async () => {
  let activeEvaluations = 0;
  let maxActiveEvaluations = 0;
  const evaluatedPullRequests = [];

  const pullRequests = await reevaluateSiblingsAfterMergedPullRequest(
    {
      GITHUB_APP_ID: "app-id",
      GITHUB_APP_PRIVATE_KEY: "private-key",
    },
    "pull_request",
    {
      action: "closed",
      repository: { owner: { login: "connfy" }, name: "review-gate" },
      installation: { id: 42 },
      pull_request: {
        number: 9,
        merged: true,
        base: { ref: "main" },
      },
    },
    { statusContext: "review-gate/codex-clean" },
    {
      getInstallationToken: async () => "installation-token",
      clientFactory: () => ({
        async openPullRequests() {
          return [12, 13, 14].map((number) => ({
            number,
            base: { ref: "main" },
          }));
        },
      }),
      evaluateAndReport: async (_env, ref) => {
        activeEvaluations += 1;
        maxActiveEvaluations = Math.max(
          maxActiveEvaluations,
          activeEvaluations,
        );
        evaluatedPullRequests.push(ref.prNumber);
        await new Promise((resolve) => setTimeout(resolve, 0));
        activeEvaluations -= 1;
      },
    },
  );

  assert.deepEqual(pullRequests, [12, 13, 14]);
  assert.deepEqual(evaluatedPullRequests, [12, 13, 14]);
  assert.equal(maxActiveEvaluations, 1);
});

test("a failed sibling does not block others and remains eligible for fallback", async () => {
  const eventEvaluations = [];
  const eventOptions = {
    getInstallationToken: async () => "installation-token",
    clientFactory: () => ({
      async openPullRequests() {
        return [12, 13].map((number) => ({
          number,
          base: { ref: "main" },
        }));
      },
    }),
    evaluateAndReport: async (_env, ref) => {
      eventEvaluations.push(ref.prNumber);
      if (ref.prNumber === 12) {
        throw new Error("temporary sibling failure");
      }
    },
  };

  await assert.rejects(
    reevaluateSiblingsAfterMergedPullRequest(
      {
        GITHUB_APP_ID: "app-id",
        GITHUB_APP_PRIVATE_KEY: "private-key",
      },
      "pull_request",
      {
        action: "closed",
        repository: { owner: { login: "connfy" }, name: "review-gate" },
        installation: { id: 42 },
        pull_request: {
          number: 9,
          merged: true,
          base: { ref: "main" },
        },
      },
      { statusContext: "review-gate/codex-clean" },
      eventOptions,
    ),
    /temporary sibling failure/,
  );
  assert.deepEqual(eventEvaluations, [12, 13]);

  const fallbackEvaluations = [];
  const summary = await sweepOpenPullRequests(
    {
      GITHUB_APP_ID: "app-id",
      GITHUB_APP_PRIVATE_KEY: "private-key",
    },
    { statusContext: "review-gate/codex-clean" },
    {
      maxInstallations: 1,
      maxRepositories: 1,
      maxPullRequests: 1,
      pageSpan: 10,
      rotationSeed: 0,
      listInstallations: async () => [{ id: 42 }],
      getInstallationToken: async () => "installation-token",
      listRepositories: async () => [
        { owner: { login: "connfy" }, name: "review-gate" },
      ],
      clientFactory: () => ({
        async openPullRequests() {
          return [{ number: 12 }];
        },
        async latestStatusForContext() {
          return null;
        },
      }),
      evaluate: async (_client, { prNumber }) => {
        fallbackEvaluations.push(prNumber);
        return {
          sha: `head-${prNumber}`,
          generation: `head-${prNumber}`,
          prState: "open",
          state: "success",
          description: "Review gate passed.",
        };
      },
      reportStatus: async () => {},
    },
  );

  assert.deepEqual(fallbackEvaluations, [12]);
  assert.equal(summary.pullRequests, 1);
  assert.equal(summary.updated, 1);
});

test("review-start retry observes a later PR body clean reaction after bounded pending rechecks", async () => {
  const sleeps = [];
  const reports = [];
  const evaluations = [
    {
      sha: "abc123",
      state: "pending",
      description: "Review bot is reviewing the latest head.",
    },
    {
      sha: "abc123",
      state: "success",
      description: "Review gate passed.",
    },
  ];

  const result = await maybeRetryReviewStart({
    result: {
      sha: "abc123",
      state: "failure",
      description: "No clean review pass after the latest head update.",
    },
    retryOnReviewStart: true,
    evaluate: async () => evaluations.shift(),
    report: async (retryResult) => {
      reports.push(retryResult.state);
    },
    sleepFn: async (delayMs) => {
      sleeps.push(delayMs);
    },
    reviewStartRetryDelayMs: 15_000,
    reviewPendingRetryIntervalMs: 7_000,
    reviewPendingRetryAttempts: 2,
  });

  assert.deepEqual(sleeps, [15_000, 7_000]);
  assert.deepEqual(reports, ["pending", "success"]);
  assert.equal(result.state, "success");
});

test("review-start retry keeps pending after bounded pending rechecks", async () => {
  const sleeps = [];
  const reports = [];
  const result = await maybeRetryReviewStart({
    result: {
      sha: "abc123",
      state: "pending",
      description: "Review bot is reviewing the latest head.",
    },
    retryOnReviewStart: true,
    evaluate: async () => ({
      sha: "abc123",
      state: "pending",
      description: "Review bot is reviewing the latest head.",
    }),
    report: async (retryResult) => {
      reports.push(retryResult.state);
    },
    sleepFn: async (delayMs) => {
      sleeps.push(delayMs);
    },
    reviewPendingRetryIntervalMs: 7_000,
    reviewPendingRetryAttempts: 2,
  });

  assert.deepEqual(sleeps, [7_000, 7_000]);
  assert.deepEqual(reports, []);
  assert.equal(result.state, "pending");
});

test("review-start retry does not poll pending reviews by default", async () => {
  const sleeps = [];
  const reports = [];
  const result = await maybeRetryReviewStart({
    result: {
      sha: "abc123",
      state: "pending",
      description: "Review bot is reviewing the latest head.",
    },
    retryOnReviewStart: true,
    evaluate: async () => {
      throw new Error("unexpected retry");
    },
    report: async (retryResult) => {
      reports.push(retryResult.state);
    },
    sleepFn: async (delayMs) => {
      sleeps.push(delayMs);
    },
  });

  assert.deepEqual(sleeps, []);
  assert.deepEqual(reports, []);
  assert.equal(result.state, "pending");
});

test("review-start retry ignores stale retry results for an old head", async () => {
  const reports = [];
  const result = await maybeRetryReviewStart({
    result: {
      sha: "new-head",
      state: "pending",
      description: "Review bot is reviewing the latest head.",
    },
    retryOnReviewStart: true,
    evaluate: async () => ({
      sha: "old-head",
      state: "success",
      description: "Review gate passed.",
    }),
    report: async (retryResult) => {
      reports.push(retryResult.state);
    },
    sleepFn: async () => {},
    reviewPendingRetryIntervalMs: 7_000,
    reviewPendingRetryAttempts: 2,
  });

  assert.deepEqual(reports, []);
  assert.equal(result.state, "pending");
});

test("scheduled sweep status reporting only writes meaningful changes", () => {
  assert.equal(
    shouldReportStatus(null, {
      state: "success",
      description: "Review gate passed.",
    }),
    true,
  );
  assert.equal(
    shouldReportStatus(
      { state: "pending", description: "Review bot is reviewing the latest head." },
      { state: "success", description: "Review gate passed." },
    ),
    true,
  );
  assert.equal(
    shouldReportStatus(
      { state: "success", description: "Review gate passed." },
      { state: "success", description: "Review gate passed." },
    ),
    false,
  );
});

test("scheduled sweep rewrites a settled disposition audit link", () => {
  assert.equal(
    shouldReportStatus(
      {
        state: "success",
        description:
          "Settled by @connfy for head abc123abc123 on base def456def456.",
        target_url: "https://github.com/old-comment",
      },
      {
        state: "success",
        description:
          "Settled by @connfy for head abc123abc123 on base def456def456.",
        targetUrl: "https://github.com/new-comment",
      },
    ),
    true,
  );
});

test("stale success is replaced with failure after the base advances", async () => {
  let pullRequestCalls = 0;
  const statuses = [];
  const published = await reportStatus(
    {
      async pullRequest() {
        pullRequestCalls += 1;
        return {
          head: { sha: settledSha },
          base: { sha: advancedBaseSha },
        };
      },
      async setStatus(...args) {
        statuses.push(args);
      },
    },
    {
      prNumber: 12,
      sha: settledSha,
      baseSha: settledBaseSha,
      state: "success",
      description: "Review gate passed.",
    },
  );

  assert.equal(published, false);
  assert.equal(pullRequestCalls, 1);
  assert.deepEqual(statuses, [
    [
      settledSha,
      {
        state: "failure",
        description: "Pull request changed during evaluation; retry required.",
      },
    ],
  ]);
});

test("stale success abstains when a newer head owns the status", async () => {
  let pullRequestCalls = 0;
  const statuses = [];
  const published = await reportStatus(
    {
      async pullRequest() {
        pullRequestCalls += 1;
        return {
          head: { sha: "new-head" },
          base: { sha: advancedBaseSha },
        };
      },
      async setStatus(...args) {
        statuses.push(args);
      },
    },
    {
      prNumber: 12,
      sha: settledSha,
      baseSha: settledBaseSha,
      state: "success",
      description: "Review gate passed.",
    },
  );

  assert.equal(published, false);
  assert.equal(pullRequestCalls, 1);
  assert.deepEqual(statuses, []);
});

test("success is published when the live head and base still match", async () => {
  let pullRequestCalls = 0;
  const statuses = [];
  const published = await reportStatus(
    {
      async pullRequest() {
        pullRequestCalls += 1;
        return {
          head: { sha: settledSha },
          base: { sha: settledBaseSha },
        };
      },
      async setStatus(...args) {
        statuses.push(args);
      },
    },
    {
      prNumber: 12,
      sha: settledSha,
      baseSha: settledBaseSha,
      state: "success",
      description: "Review gate passed.",
      targetUrl: "https://github.com/connfy/review-gate/pull/9",
    },
  );

  assert.equal(published, true);
  assert.equal(pullRequestCalls, 1);
  assert.deepEqual(statuses, [
    [
      settledSha,
      {
        state: "success",
        description: "Review gate passed.",
        targetUrl: "https://github.com/connfy/review-gate/pull/9",
      },
    ],
  ]);
});

test("failure publication does not re-fetch the pull request", async () => {
  let pullRequestCalls = 0;
  const statuses = [];
  const published = await reportStatus(
    {
      async pullRequest() {
        pullRequestCalls += 1;
      },
      async setStatus(...args) {
        statuses.push(args);
      },
    },
    {
      prNumber: 12,
      sha: settledSha,
      baseSha: settledBaseSha,
      state: "failure",
      description: "Review required for the latest head.",
    },
  );

  assert.equal(published, true);
  assert.equal(pullRequestCalls, 0);
  assert.deepEqual(statuses, [
    [
      settledSha,
      {
        state: "failure",
        description: "Review required for the latest head.",
        targetUrl: undefined,
      },
    ],
  ]);
});

test("scheduled pending sweep evaluates a queued PR and removes a terminal result", async () => {
  const ref = {
    installationId: 42,
    owner: "connfy",
    repo: "aimstrings-web",
    prNumber: 245,
    sha: "abc123",
  };
  const key = pendingReviewKey(ref);
  const deleted = [];
  const reports = [];
  const namespace = {
    async list() {
      return {
        keys: [{ name: key, metadata: ref }],
        list_complete: true,
      };
    },
    async put() {
      throw new Error("unexpected put");
    },
    async delete(deletedKey) {
      deleted.push(deletedKey);
    },
  };

  const summary = await sweepPendingPullRequests(
    {
      PENDING_REVIEWS: namespace,
      GITHUB_APP_ID: "app-id",
      GITHUB_APP_PRIVATE_KEY: "private-key",
    },
    { statusContext: "review-gate/codex-clean" },
    {
      maxPullRequests: 2,
      rotationSeed: 0,
      getInstallationToken: async (_appId, _privateKey, installationId) => {
        assert.equal(installationId, 42);
        return "installation-token";
      },
      clientFactory: (token, owner, repo) => {
        assert.equal(token, "installation-token");
        assert.equal(`${owner}/${repo}`, "connfy/aimstrings-web");
        return {
          async latestStatusForContext() {
            return {
              state: "pending",
              description: "Review bot is reviewing the latest head.",
            };
          },
        };
      },
      evaluate: async (_client, evaluationRef) => {
        assert.deepEqual(evaluationRef, { prNumber: 245 });
        return {
          sha: "abc123",
          state: "success",
          description: "Review gate passed.",
        };
      },
      reportStatus: async (_client, result) => {
        reports.push(result.state);
      },
    },
  );

  assert.deepEqual(reports, ["success"]);
  assert.deepEqual(deleted, [key]);
  assert.equal(summary.pullRequests, 1);
  assert.equal(summary.updated, 1);
  assert.equal(summary.removed, 1);
  assert.deepEqual(summary.processedRefs, ["connfy/aimstrings-web#245"]);
});

test("scheduled pending sweep leaves failed queued PRs eligible for fallback", async () => {
  const ref = {
    installationId: 42,
    owner: "connfy",
    repo: "aimstrings-web",
    prNumber: 245,
    sha: "abc123",
  };
  const namespace = {
    async list() {
      return {
        keys: [{ name: pendingReviewKey(ref), metadata: ref }],
        list_complete: true,
      };
    },
  };

  const summary = await sweepPendingPullRequests(
    {
      PENDING_REVIEWS: namespace,
      GITHUB_APP_ID: "app-id",
      GITHUB_APP_PRIVATE_KEY: "private-key",
    },
    { statusContext: "review-gate/codex-clean" },
    {
      maxPullRequests: 2,
      rotationSeed: 0,
      getInstallationToken: async () => {
        throw new Error("stale installation");
      },
    },
  );

  assert.equal(summary.pullRequests, 1);
  assert.equal(summary.errors, 1);
  assert.deepEqual(summary.processedRefs, []);
});

test("scheduled orchestration keeps separate pending and fallback budgets", async () => {
  const calls = [];
  const summary = await runScheduledSweep(
    { SWEEP_MAX_PULL_REQUESTS: "3" },
    { statusContext: "review-gate/codex-clean" },
    {
      rotationSeed: 17,
      pendingSweep: async (_env, _config, options) => {
        calls.push(["pending", options.maxPullRequests, options.rotationSeed]);
        return {
          enabled: true,
          queued: 2,
          pullRequests: 2,
          updated: 1,
          unchanged: 1,
          removed: 1,
          requeued: 0,
          errors: 0,
          limited: false,
          processedRefs: ["connfy/aimstrings-web#245", "connfy/review-gate#4"],
        };
      },
      openSweep: async (_env, _config, options) => {
        calls.push([
          "open",
          options.maxPullRequests,
          options.rotationSeed,
          [...options.excludedPullRequests],
        ]);
        return {
          installations: 1,
          repositories: 1,
          pullRequests: 1,
          updated: 0,
          unchanged: 1,
          errors: 0,
          limited: false,
        };
      },
    },
  );

  assert.deepEqual(calls, [
    ["pending", 2, 17],
    [
      "open",
      3,
      17,
      ["connfy/aimstrings-web#245", "connfy/review-gate#4"],
    ],
  ]);
  assert.equal(summary.pullRequests, 3);
  assert.equal(summary.updated, 1);
  assert.equal(summary.unchanged, 2);
  assert.equal("processedRefs" in summary.pending, false);
});

test("open fallback backfills candidates excluded by the pending sweep", async () => {
  const requestedLimits = [];
  const evaluatedPullRequests = [];
  const summary = await sweepOpenPullRequests(
    {
      GITHUB_APP_ID: "app-id",
      GITHUB_APP_PRIVATE_KEY: "private-key",
    },
    { statusContext: "review-gate/codex-clean" },
    {
      maxInstallations: 1,
      maxRepositories: 1,
      maxPullRequests: 2,
      pageSpan: 10,
      rotationSeed: 0,
      excludedPullRequests: new Set([
        "connfy/review-gate#1",
        "connfy/review-gate#2",
      ]),
      listInstallations: async () => [{ id: 42 }],
      getInstallationToken: async () => "installation-token",
      listRepositories: async () => [
        { owner: { login: "connfy" }, name: "review-gate" },
      ],
      clientFactory: () => ({
        async openPullRequests({ limit }) {
          requestedLimits.push(limit);
          return [1, 2, 3, 4].map((number) => ({ number }));
        },
        async latestStatusForContext() {
          return null;
        },
      }),
      evaluate: async (_client, { prNumber }) => {
        evaluatedPullRequests.push(prNumber);
        return {
          sha: `head-${prNumber}`,
          generation: `head-${prNumber}`,
          prState: "open",
          state: "success",
          description: "Review gate passed.",
        };
      },
      reportStatus: async () => {},
    },
  );

  assert.deepEqual(requestedLimits, [4]);
  assert.deepEqual(evaluatedPullRequests, [3, 4]);
  assert.equal(summary.pullRequests, 2);
  assert.equal(summary.updated, 2);
});

test("scheduled pending sweep does not spend two slots on stale heads of one PR", async () => {
  const oldKey = pendingReviewKey({
    installationId: 42,
    owner: "connfy",
    repo: "aimstrings-web",
    prNumber: 245,
    sha: "old-head",
  });
  const newKey = pendingReviewKey({
    installationId: 42,
    owner: "connfy",
    repo: "aimstrings-web",
    prNumber: 245,
    sha: "new-head",
  });
  let evaluations = 0;
  const namespace = {
    async list() {
      return {
        keys: [{ name: oldKey }, { name: newKey }],
        list_complete: true,
      };
    },
    async put() {},
    async delete() {},
  };

  const summary = await sweepPendingPullRequests(
    {
      PENDING_REVIEWS: namespace,
      GITHUB_APP_ID: "app-id",
      GITHUB_APP_PRIVATE_KEY: "private-key",
    },
    { statusContext: "review-gate/codex-clean" },
    {
      maxPullRequests: 2,
      rotationSeed: 0,
      getInstallationToken: async () => "installation-token",
      clientFactory: () => ({
        async latestStatusForContext() {
          return {
            state: "pending",
            description: "Review bot is reviewing the latest head.",
          };
        },
      }),
      evaluate: async () => {
        evaluations += 1;
        return {
          sha: "new-head",
          state: "pending",
          description: "Review bot is reviewing the latest head.",
        };
      },
    },
  );

  assert.equal(evaluations, 1);
  assert.equal(summary.queued, 2);
  assert.equal(summary.pullRequests, 1);
});

test("reportStatus skips closed pull requests and unchanged existing statuses", async () => {
  const closedWrites = [];
  const closedPublished = await reportStatus(
    {
      async pullRequest() {
        return {
          state: "closed",
          head: { sha: settledSha },
          base: { sha: settledBaseSha },
        };
      },
      async setStatus(...args) {
        closedWrites.push(args);
      },
    },
    {
      prNumber: 144,
      sha: settledSha,
      baseSha: settledBaseSha,
      state: "success",
      description: "Review gate passed.",
      targetUrl: "https://github.com/connfy/rmo-center/pull/144",
    },
  );
  assert.equal(closedPublished, false);
  assert.equal(closedWrites.length, 0);

  const dupWrites = [];
  const dupPublished = await reportStatus(
    {
      async pullRequest() {
        return {
          state: "open",
          head: { sha: settledSha },
          base: { sha: settledBaseSha },
        };
      },
      async latestStatusForContext() {
        return {
          state: "success",
          description: "Review gate passed.",
          target_url: "https://github.com/connfy/rmo-center/pull/145",
        };
      },
      async setStatus(...args) {
        dupWrites.push(args);
      },
    },
    {
      prNumber: 145,
      sha: settledSha,
      baseSha: settledBaseSha,
      state: "success",
      description: "Review gate passed.",
      targetUrl: "https://github.com/connfy/rmo-center/pull/145",
    },
  );
  assert.equal(dupPublished, false);
  assert.equal(dupWrites.length, 0);

  // Even if the previous status changed or a concurrent merge moved the PR base
  // while reading latestStatusForContext, the live PR recheck prevents stale success.
  let currentBaseSha = settledBaseSha;
  const raceWrites = [];
  const racePublished = await reportStatus(
    {
      async latestStatusForContext() {
        currentBaseSha = "d".repeat(40);
        return { state: "pending", description: "Waiting for review" };
      },
      async pullRequest() {
        return {
          state: "open",
          head: { sha: settledSha },
          base: { sha: currentBaseSha },
        };
      },
      async setStatus(...args) {
        raceWrites.push(args);
      },
    },
    {
      prNumber: 146,
      sha: settledSha,
      baseSha: settledBaseSha,
      state: "success",
      description: "Review gate passed.",
      targetUrl: "https://github.com/connfy/rmo-center/pull/146",
    },
  );
  assert.equal(racePublished, false);
  assert.equal(raceWrites.length, 1);
  assert.equal(raceWrites[0][1].state, "failure");

  // Even when an earlier matching success status exists, a concurrent base
  // advance must fail closed rather than leaving the stale success intact.
  const staleSuccessWrites = [];
  const staleSuccessPublished = await reportStatus(
    {
      async latestStatusForContext() {
        return {
          state: "success",
          description: "Review gate passed.",
          target_url: "https://github.com/connfy/rmo-center/pull/147",
        };
      },
      async pullRequest() {
        return {
          state: "open",
          head: { sha: settledSha },
          base: { sha: "e".repeat(40) },
        };
      },
      async setStatus(...args) {
        staleSuccessWrites.push(args);
      },
    },
    {
      prNumber: 147,
      sha: settledSha,
      baseSha: settledBaseSha,
      state: "success",
      description: "Review gate passed.",
      targetUrl: "https://github.com/connfy/rmo-center/pull/147",
    },
  );
  assert.equal(staleSuccessPublished, false);
  assert.equal(staleSuccessWrites.length, 1);
  assert.equal(staleSuccessWrites[0][1].state, "failure");
});
