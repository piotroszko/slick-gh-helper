// slick-plugin {"id":"GhHelper","name":"GitHub PR Helper","description":"Shows approval counts and merged status for GitHub pull request links in Slack messages as a badge or inline link text."}
(globalThis.__slickPlugins ??= []).push((require) => {
var module = { exports: {} }, exports = module.exports;
"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/plugins/GhHelper/index.ts
var index_exports = {};
__export(index_exports, {
  default: () => GhHelper
});
module.exports = __toCommonJS(index_exports);
var import_slick = require("$slick");

// src/plugins/GhHelper/pr.ts
var STATUS_STATES = { open: true, closed: true, merged: true };
function parsePrStatus(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const status = value;
  if (typeof status.state !== "string" || STATUS_STATES[status.state] !== true) return null;
  if (typeof status.merged !== "boolean") return null;
  if (typeof status.approvals !== "number" || !Number.isInteger(status.approvals) || status.approvals < 0) {
    return null;
  }
  let branch;
  if (status.branch !== void 0 && status.branch !== null) {
    if (typeof status.branch !== "string" || !status.branch.trim()) return null;
    branch = status.branch.trim();
  }
  let sourceBranch;
  if (status.sourceBranch !== void 0 && status.sourceBranch !== null) {
    if (typeof status.sourceBranch !== "string" || !status.sourceBranch.trim()) return null;
    sourceBranch = status.sourceBranch.trim();
  }
  return {
    state: status.state,
    merged: status.merged,
    approvals: status.approvals,
    ...branch ? { branch } : {},
    ...sourceBranch ? { sourceBranch } : {}
  };
}
var DEFAULT_REQUIRED_APPROVALS = 2;
var DEFAULT_HOSTS = ["github.com"];
var HOST_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
var SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;
var PR_URL_RE = /https?:\/\/([a-z0-9.-]+)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)/gi;
var MAX_DEPTH = 10;
var MAX_NODES = 5e3;
var MESSAGE_FIELDS = ["text", "pretext", "blocks", "attachments"];
function normalizeHost(value) {
  if (typeof value !== "string") return null;
  const host = value.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (!host || host.length > 253 || !host.includes(".") || !HOST_RE.test(host)) return null;
  return host;
}
function parseHosts(value) {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(/[\s,]+/) : [];
  const hosts = [];
  for (const entry of raw) {
    const host = normalizeHost(entry);
    if (host && !hosts.includes(host)) hosts.push(host);
  }
  return hosts.length ? hosts : [...DEFAULT_HOSTS];
}
function makeRef(hostRaw, owner, repo, numberRaw, hosts) {
  const host = normalizeHost(hostRaw);
  if (!host || !hosts.includes(host)) return null;
  if (!SEGMENT_RE.test(owner) || !SEGMENT_RE.test(repo)) return null;
  if (owner === "." || owner === ".." || repo === "." || repo === "..") return null;
  const number = Number(numberRaw);
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  const ownerKey = owner.toLowerCase();
  const repoKeyPart = repo.toLowerCase();
  return {
    url: `https://${host}/${owner}/${repo}/pull/${number}`,
    host,
    owner,
    repo,
    number,
    key: `${host}/${ownerKey}/${repoKeyPart}#${number}`,
    repoKey: `${host}/${ownerKey}/${repoKeyPart}`
  };
}
function parsePrUrl(raw, hosts = DEFAULT_HOSTS) {
  const match = /^https?:\/\/([a-z0-9.-]+)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:[/?#]\S*)?$/i.exec(
    raw.trim()
  );
  if (!match) return null;
  return makeRef(match[1], match[2], match[3], match[4], hosts);
}
function findPrUrlMatches(text, hosts = DEFAULT_HOSTS) {
  const matches = [];
  const regex = new RegExp(PR_URL_RE.source, PR_URL_RE.flags);
  let match;
  while (match = regex.exec(text)) {
    const ref = makeRef(match[1], match[2], match[3], match[4], hosts);
    if (!ref) continue;
    matches.push({
      start: match.index,
      end: match.index + match[0].length,
      text: match[0],
      ref
    });
  }
  return matches;
}
function extractPrRefsFromText(text, hosts = DEFAULT_HOSTS) {
  const refs = [];
  const seen = /* @__PURE__ */ new Set();
  for (const match of findPrUrlMatches(text, hosts)) {
    if (seen.has(match.ref.key)) continue;
    seen.add(match.ref.key);
    refs.push(match.ref);
  }
  return refs;
}
function collectPrRefs(message, hosts = DEFAULT_HOSTS) {
  const refs = [];
  const seen = /* @__PURE__ */ new Set();
  const visited = /* @__PURE__ */ new WeakSet();
  let nodes = 0;
  const addText = (text) => {
    for (const ref of extractPrRefsFromText(text, hosts)) {
      if (seen.has(ref.key)) continue;
      seen.add(ref.key);
      refs.push(ref);
    }
  };
  const visit = (value, depth) => {
    if (depth > MAX_DEPTH || nodes >= MAX_NODES) return;
    nodes++;
    if (typeof value === "string") {
      addText(value);
      return;
    }
    if (!value || typeof value !== "object") return;
    if (visited.has(value)) return;
    visited.add(value);
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    for (const nested of Object.values(value)) {
      if (typeof nested === "string" || nested && typeof nested === "object") {
        visit(nested, depth + 1);
      }
    }
  };
  if (typeof message === "string") {
    visit(message, 0);
  } else if (message && typeof message === "object") {
    for (const field of MESSAGE_FIELDS) {
      visit(message[field], 0);
    }
  }
  return refs;
}
function reviewLogin(review) {
  const user = review.user;
  if (typeof user === "object" && user !== null && "login" in user && typeof user.login === "string") {
    return user.login;
  }
  const author = review.author;
  if (typeof author === "object" && author !== null && "login" in author && typeof author.login === "string") {
    return author.login;
  }
  return null;
}
function countApprovals(reviews) {
  const latest = /* @__PURE__ */ new Map();
  for (const review of reviews) {
    if (!review || typeof review !== "object" || Array.isArray(review)) continue;
    const login = reviewLogin(review);
    if (!login) continue;
    const state = "state" in review && typeof review.state === "string" ? review.state.toUpperCase() : "";
    if (state === "APPROVED") latest.set(login.toLowerCase(), true);
    else if (state === "CHANGES_REQUESTED" || state === "DISMISSED") latest.set(login.toLowerCase(), false);
  }
  let approvals = 0;
  for (const approved of latest.values()) {
    if (approved) approvals++;
  }
  return approvals;
}
function formatPrStatus(status) {
  if (status.merged) return "merged";
  return `${status.approvals} ${status.approvals === 1 ? "approval" : "approvals"}`;
}
function prLinkLabel(pr, status) {
  return `${pr.repo} - ${formatPrStatus(status)}`;
}
function parseBranchThresholds(value) {
  const thresholds = /* @__PURE__ */ new Map();
  if (typeof value !== "string") return thresholds;
  for (const raw of value.split(/[,\n]+/)) {
    const entry = raw.trim();
    if (!entry) continue;
    let branch = entry;
    let count = 1;
    const separator = entry.lastIndexOf("=");
    if (separator !== -1) {
      branch = entry.slice(0, separator).trim();
      const countText = entry.slice(separator + 1).trim();
      if (!branch || !/^\d+$/.test(countText)) continue;
      count = Number(countText);
      if (!Number.isSafeInteger(count) || count < 1) continue;
    }
    if (branch) thresholds.set(branch, count);
  }
  return thresholds;
}
function requiredApprovals(branch, thresholds) {
  if (typeof branch !== "string") return DEFAULT_REQUIRED_APPROVALS;
  return thresholds.get(branch.trim()) ?? DEFAULT_REQUIRED_APPROVALS;
}

// src/plugins/GhHelper/badges.ts
var BADGE_DESIGNS = [
  "classic",
  "approvalMeter",
  "ledgerChip",
  "miniCard",
  "splitTag"
];
var DESIGN_CLASS = {
  approvalMeter: "meter",
  ledgerChip: "ledger",
  miniCard: "card",
  splitTag: "split"
};
function parseBadgeDesign(value) {
  return typeof value === "string" && BADGE_DESIGNS.includes(value) ? value : "classic";
}
var BRANCH_COLORS = {
  development: "blue",
  dev: "blue",
  develop: "blue",
  qa: "yellow",
  staging: "orange",
  prod: "red",
  production: "red",
  master: "red",
  base: "red",
  main: "red"
};
function branchColor(branch) {
  return BRANCH_COLORS[branch.trim().toLowerCase()] ?? null;
}
function branchClass(branch, prefix) {
  const color = branchColor(branch);
  return color ? `${prefix} ${prefix}--${color}` : prefix;
}
function requiredCount(status, thresholds) {
  return Math.max(1, requiredApprovals(status.branch, thresholds));
}
function isReady(status, thresholds) {
  return !status.merged && status.approvals >= requiredCount(status, thresholds);
}
function badgeClass(base, status, thresholds, design) {
  const modifier = status.merged ? "--merged" : status.approvals === 0 ? "--zero" : isReady(status, thresholds) ? "--green" : "";
  const className = modifier ? `${base} ${base}${modifier}` : base;
  if (design === "classic") return className;
  return `${className} ${base}--design-${DESIGN_CLASS[design]} slick-gh-helper-design-${DESIGN_CLASS[design]}`;
}
function classicBranchText(branch, key) {
  const color = branchColor(branch);
  return React.createElement(
    "span",
    {
      key,
      className: ["slick-gh-helper-badge-branch", color ? `slick-gh-helper-badge-branch--${color}` : null].filter(Boolean).join(" ")
    },
    branch
  );
}
function branchText(branch, key) {
  return React.createElement(
    "span",
    { key, className: branchClass(branch, "slick-gh-helper-badge-branch") },
    branch
  );
}
function branchArrow(key, arrowClass = "slick-gh-helper-badge-branch-arrow", label = " \u2190 ") {
  return React.createElement("span", { key, className: arrowClass }, label);
}
function branchRow(status, key = "branches") {
  if (!status.branch || !status.sourceBranch) return null;
  return React.createElement(
    "span",
    { key, className: "slick-gh-helper-badge-branches" },
    branchText(status.branch, "target"),
    branchArrow("arrow"),
    branchText(status.sourceBranch, "source")
  );
}
function cardBranchChip(branch, key) {
  return React.createElement(
    "span",
    { key, className: branchClass(branch, "slick-gh-helper-card-branch") },
    branch
  );
}
function classicContent(pr, status, showBranches) {
  const label = React.createElement(
    "span",
    { className: "slick-gh-helper-badge-label" },
    React.createElement("span", { className: "slick-gh-helper-badge-repo" }, pr.repo),
    ` - ${formatPrStatus(status)}`
  );
  if (!showBranches || !status.branch || !status.sourceBranch) return label;
  return React.createElement(
    "span",
    { className: "slick-gh-helper-badge-content" },
    label,
    React.createElement(
      "span",
      { className: "slick-gh-helper-badge-branches" },
      classicBranchText(status.branch, "target"),
      React.createElement("span", { key: "arrow", className: "slick-gh-helper-badge-branch-arrow" }, " <- "),
      classicBranchText(status.sourceBranch, "source")
    )
  );
}
function meterContent(pr, status, showBranches, thresholds) {
  const ready = isReady(status, thresholds);
  const glyph = status.merged || ready ? "\u2713" : "\u25CB";
  const required = requiredCount(status, thresholds);
  const slots = Math.min(required, 4);
  const filled = Math.min(status.approvals, slots);
  const meter = status.merged ? null : React.createElement(
    "span",
    { key: "meter", className: "slick-gh-helper-meter" },
    Array.from(
      { length: slots },
      (_, index) => React.createElement("i", {
        key: index,
        className: index < filled ? "on" : void 0
      })
    )
  );
  const top = React.createElement(
    "span",
    { key: "top", className: "slick-gh-helper-meter-top" },
    React.createElement("span", { className: "slick-gh-helper-badge-repo" }, pr.repo),
    React.createElement("span", { className: "slick-gh-helper-meter-status" }, formatPrStatus(status)),
    meter
  );
  const contentChildren = [top];
  if (showBranches) {
    const branches = branchRow(status);
    if (branches) contentChildren.push(branches);
  }
  return [
    React.createElement("span", { key: "glyph", className: "slick-gh-helper-meter-glyph" }, glyph),
    React.createElement("span", { key: "content", className: "slick-gh-helper-meter-content" }, contentChildren)
  ];
}
function ledgerContent(pr, status, showBranches, thresholds) {
  const ready = isReady(status, thresholds);
  const word = status.merged ? "MERGED" : ready ? "READY" : "OPEN";
  const required = requiredCount(status, thresholds);
  const filled = Math.min(status.approvals, required);
  const primaryChildren = [
    React.createElement("span", { key: "repo", className: "slick-gh-helper-badge-repo" }, pr.repo),
    React.createElement("span", { key: "num", className: "slick-gh-helper-ledger-num" }, `#${pr.number}`)
  ];
  if (!status.merged) {
    primaryChildren.push(
      React.createElement(
        "span",
        { key: "count", className: "slick-gh-helper-ledger-count" },
        `${filled}/${required}`
      )
    );
  }
  const detailChildren = [
    React.createElement("span", { key: "primary", className: "slick-gh-helper-ledger-primary" }, primaryChildren)
  ];
  if (showBranches) {
    const branches = branchRow(status);
    if (branches) detailChildren.push(branches);
  }
  return [
    React.createElement("span", { key: "state", className: "slick-gh-helper-ledger-state" }, word),
    React.createElement("span", { key: "detail", className: "slick-gh-helper-ledger-detail" }, detailChildren)
  ];
}
function cardContent(pr, status, showBranches, thresholds) {
  const ready = isReady(status, thresholds);
  const verdict = status.merged ? "Merged" : ready ? "Ready" : "Needs review";
  const required = requiredCount(status, thresholds);
  const slots = Math.min(required, 4);
  const filled = Math.min(status.approvals, slots);
  const pips = React.createElement(
    "span",
    { key: "pips", className: "slick-gh-helper-card-pips" },
    Array.from(
      { length: slots },
      (_, index) => React.createElement(
        "span",
        {
          key: index,
          className: index < filled ? "slick-gh-helper-card-pip slick-gh-helper-card-pip--on" : "slick-gh-helper-card-pip"
        },
        index < filled ? "\u2713" : ""
      )
    )
  );
  const hasBranches = showBranches && status.branch && status.sourceBranch;
  const countText = hasBranches ? `${filled} of ${required}` : `${filled} of ${required} approvals`;
  const metaChildren = [
    pips,
    React.createElement("span", { key: "count", className: "slick-gh-helper-card-count" }, countText)
  ];
  if (hasBranches) {
    metaChildren.push(
      React.createElement("span", { key: "divider", className: "slick-gh-helper-card-divider" }, "\xB7"),
      cardBranchChip(status.branch, "target"),
      branchArrow("arrow", "slick-gh-helper-badge-branch-arrow", "\u2190"),
      cardBranchChip(status.sourceBranch, "source")
    );
  }
  return [
    React.createElement(
      "span",
      { key: "head", className: "slick-gh-helper-card-head" },
      React.createElement("span", { key: "dot", className: "slick-gh-helper-card-dot" }),
      React.createElement("span", { key: "repo", className: "slick-gh-helper-badge-repo" }, pr.repo),
      React.createElement("span", { key: "num", className: "slick-gh-helper-card-num" }, `#${pr.number}`),
      React.createElement("span", { key: "verdict", className: "slick-gh-helper-card-verdict" }, verdict)
    ),
    React.createElement("span", { key: "meta", className: "slick-gh-helper-card-meta" }, metaChildren)
  ];
}
function splitContent(pr, status, showBranches, thresholds) {
  const ready = isReady(status, thresholds);
  const word = status.merged ? "Merged" : ready ? "Ready" : "Open";
  const required = requiredCount(status, thresholds);
  const filled = Math.min(status.approvals, required);
  const stateChildren = [
    React.createElement("span", { key: "word", className: "slick-gh-helper-split-word" }, word)
  ];
  if (!status.merged) {
    stateChildren.push(
      React.createElement("span", { key: "count", className: "slick-gh-helper-split-count" }, `${filled}/${required}`)
    );
  }
  const bodyChildren = [
    React.createElement("span", { key: "repo", className: "slick-gh-helper-badge-repo" }, pr.repo)
  ];
  if (showBranches) {
    const branches = branchRow(status);
    if (branches) bodyChildren.push(branches);
  }
  return [
    React.createElement("span", { key: "state", className: "slick-gh-helper-split-state" }, stateChildren),
    React.createElement("span", { key: "body", className: "slick-gh-helper-split-body" }, bodyChildren)
  ];
}
function badgeContent(pr, status, options) {
  const { design, showBranches, thresholds } = options;
  if (design === "approvalMeter") return meterContent(pr, status, showBranches, thresholds);
  if (design === "ledgerChip") return ledgerContent(pr, status, showBranches, thresholds);
  if (design === "miniCard") return cardContent(pr, status, showBranches, thresholds);
  if (design === "splitTag") return splitContent(pr, status, showBranches, thresholds);
  return classicContent(pr, status, showBranches);
}

// src/plugins/GhHelper/bridge.ts
function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function bridgeEndpoint(baseUrl) {
  let parsed;
  try {
    parsed = new URL(baseUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  return `${parsed.href.replace(/\/+$/, "")}/pr`;
}
async function lookupPr(fetchFn, baseUrl, request) {
  const endpoint = bridgeEndpoint(baseUrl);
  if (!endpoint) return { kind: "unavailable", message: "Invalid bridge URL." };
  let response;
  try {
    response = await fetchFn(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request)
    });
  } catch (error) {
    return {
      kind: "unavailable",
      message: error instanceof Error ? error.message : "Bridge request failed."
    };
  }
  let data;
  try {
    data = JSON.parse(response.body);
  } catch {
    return {
      kind: "unavailable",
      message: `Bridge returned HTTP ${response.status} with invalid JSON.`
    };
  }
  if (!isObject(data)) {
    return { kind: "unavailable", message: `Bridge returned HTTP ${response.status}.` };
  }
  if (data.ok === true) {
    const account = typeof data.account === "string" && data.account ? data.account : null;
    const status = parsePrStatus(data.status);
    if (!account || !status) return { kind: "unavailable", message: "Bridge response was malformed." };
    return { kind: "ok", account, status };
  }
  if (data.ok === false && data.reason === "no-access") return { kind: "no-access" };
  const message = typeof data.message === "string" && data.message ? data.message : typeof data.reason === "string" && data.reason ? data.reason : `Bridge returned HTTP ${response.status}.`;
  return { kind: "unavailable", message };
}

// src/plugins/GhHelper/github.ts
var STATUS_STATES2 = {
  open: "open",
  closed: "closed",
  merged: "merged"
};
function authMode(token) {
  return typeof token === "string" && token.trim() ? "token" : "anon";
}
function apiBase(host) {
  return host === "github.com" ? "https://api.github.com" : `https://${host}/api/v3`;
}
function prApiUrl(host, owner, repo, number, suffix = "") {
  const base = apiBase(host);
  return `${base}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}${suffix}`;
}
function githubHeaders(token) {
  const headers = {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28"
  };
  if (typeof token === "string" && token.trim()) headers.authorization = `Bearer ${token.trim()}`;
  return headers;
}
function readJsonObject(body) {
  let value;
  try {
    value = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value;
}
function readJsonArray(body) {
  let value;
  try {
    value = JSON.parse(body);
  } catch {
    return null;
  }
  return Array.isArray(value) ? value : null;
}
function apiErrorMessage(status, body) {
  const data = readJsonObject(body);
  if (data && typeof data.message === "string" && data.message.trim()) {
    return `GitHub API (${status}): ${data.message.trim().slice(0, 160)}`;
  }
  return `GitHub API returned HTTP ${status}.`;
}
function pullRef(pull, side) {
  const value = pull[side];
  if (typeof value !== "object" || value === null || Array.isArray(value)) return void 0;
  const ref = value.ref;
  return typeof ref === "string" && ref.trim() ? ref.trim() : void 0;
}
function summarizePull(pull, reviews) {
  const rawState = typeof pull.state === "string" ? pull.state.toUpperCase() : "";
  const merged = pull.merged === true || typeof pull.merged_at === "string" && pull.merged_at !== "" || rawState === "MERGED";
  const state = merged ? "merged" : STATUS_STATES2[rawState.toLowerCase()] ?? "open";
  const branch = pullRef(pull, "base");
  const sourceBranch = pullRef(pull, "head");
  return {
    state,
    merged,
    approvals: countApprovals(reviews),
    ...branch ? { branch } : {},
    ...sourceBranch ? { sourceBranch } : {}
  };
}
async function fetchReviews(fetchFn, pr, headers) {
  const reviews = [];
  const base = prApiUrl(pr.host, pr.owner, pr.repo, pr.number, "/reviews");
  for (let page = 1; page <= 10; page++) {
    const url = `${base}?per_page=100&page=${page}`;
    let response;
    try {
      response = await fetchFn(url, { headers });
    } catch (error) {
      return {
        ok: false,
        result: {
          kind: "error",
          message: error instanceof Error ? error.message : "GitHub request failed."
        }
      };
    }
    if (response.status !== 200) {
      return { ok: false, result: { kind: "error", message: apiErrorMessage(response.status, response.body) } };
    }
    const batch = readJsonArray(response.body);
    if (!batch) {
      return { ok: false, result: { kind: "error", message: "GitHub returned invalid review JSON." } };
    }
    for (const review of batch) reviews.push(review);
    if (batch.length < 100) break;
  }
  return { ok: true, reviews };
}
async function fetchPrStatus(fetchFn, pr, token) {
  const headers = githubHeaders(token);
  const url = prApiUrl(pr.host, pr.owner, pr.repo, pr.number);
  let response;
  try {
    response = await fetchFn(url, { headers });
  } catch (error) {
    return {
      kind: "error",
      message: error instanceof Error ? error.message : "GitHub request failed."
    };
  }
  if (response.status === 404) return { kind: "skip" };
  if (response.status !== 200) {
    return { kind: "error", message: apiErrorMessage(response.status, response.body) };
  }
  const pull = readJsonObject(response.body);
  if (!pull) return { kind: "error", message: "GitHub returned invalid pull request JSON." };
  const preview = summarizePull(pull, []);
  if (preview.merged) return { kind: "ok", status: preview };
  const reviews = await fetchReviews(fetchFn, pr, headers);
  if (!reviews.ok) return reviews.result;
  return { kind: "ok", status: summarizePull(pull, reviews.reviews) };
}

// src/plugins/GhHelper/server.ts
function isObject2(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
var RECONNECT_MIN_MS = 1e3;
var RECONNECT_MAX_MS = 3e4;
function serverSocketUrl(baseUrl) {
  let parsed;
  try {
    parsed = new URL(baseUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol === "http:") parsed.protocol = "ws:";
  else if (parsed.protocol === "https:") parsed.protocol = "wss:";
  else return null;
  parsed.search = "";
  parsed.hash = "";
  parsed.pathname = `${parsed.pathname.replace(/\/+$/, "")}/ws`;
  return parsed.href;
}
function defaultSocketFactory(url) {
  const Ctor = globalThis.WebSocket;
  if (typeof Ctor !== "function") throw new Error("WebSocket is not available.");
  return new Ctor(url);
}
var ServerWebSocketClient = class {
  url;
  token;
  onStatuses;
  log;
  socketFactory;
  watches = /* @__PURE__ */ new Map();
  socket = null;
  authenticated = false;
  stopped = false;
  fatalAuth = false;
  reconnectTimer = null;
  reconnectDelayMs = RECONNECT_MIN_MS;
  constructor(baseUrl, token, onStatuses, log = () => {
  }, socketFactory = defaultSocketFactory) {
    this.url = serverSocketUrl(baseUrl);
    this.token = token.trim();
    this.onStatuses = onStatuses;
    this.log = log;
    this.socketFactory = socketFactory;
  }
  watch(key, prs) {
    this.watches.set(key, prs);
    this.ensureConnected();
    this.sendWatch();
    return () => {
      if (!this.watches.delete(key)) return;
      this.sendWatch();
    };
  }
  stop() {
    this.stopped = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const socket = this.socket;
    this.socket = null;
    this.authenticated = false;
    this.watches.clear();
    if (socket) {
      try {
        socket.close();
      } catch {
      }
    }
  }
  ensureConnected() {
    if (this.stopped || this.fatalAuth || this.socket || this.watches.size === 0) return;
    if (!this.url) {
      this.log("Server PR lookup failed:", "Invalid server URL.");
      return;
    }
    let socket;
    try {
      socket = this.socketFactory(this.url);
    } catch (error) {
      this.log(
        "Server PR lookup failed:",
        error instanceof Error ? error.message : error
      );
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    this.authenticated = false;
    socket.addEventListener("open", () => {
      if (this.socket !== socket) return;
      this.sendRaw({ type: "auth", token: this.token });
    });
    socket.addEventListener("message", (event) => {
      if (this.socket !== socket) return;
      this.handleMessage(socket, event);
    });
    socket.addEventListener("close", () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.authenticated = false;
      if (!this.stopped && !this.fatalAuth) this.scheduleReconnect();
    });
    socket.addEventListener("error", () => {
    });
  }
  handleMessage(socket, event) {
    const data = isObject2(event) && typeof event.data === "string" ? event.data : null;
    if (data === null) return;
    let parsed;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    if (!isObject2(parsed)) return;
    if (parsed.type === "auth") {
      if (parsed.ok === true) {
        this.authenticated = true;
        this.reconnectDelayMs = RECONNECT_MIN_MS;
        this.sendWatch();
      }
      return;
    }
    if (parsed.type === "statuses") {
      if (!this.authenticated || !isObject2(parsed.statuses)) return;
      const statuses = {};
      for (const [key, value] of Object.entries(parsed.statuses)) {
        const status = parsePrStatus(value);
        if (status) statuses[key] = status;
      }
      if (Object.keys(statuses).length) this.onStatuses(statuses);
      return;
    }
    if (parsed.type === "error") {
      const reason = typeof parsed.reason === "string" ? parsed.reason : "";
      const message = typeof parsed.message === "string" && parsed.message ? parsed.message : reason || "Server rejected the WebSocket request.";
      if (reason === "unauthorized") {
        this.fatalAuth = true;
        this.log("Server rejected auth token:", message);
        try {
          socket.close();
        } catch {
        }
      } else {
        this.log("Server PR lookup failed:", message);
      }
    }
  }
  sendWatch() {
    const socket = this.socket;
    if (!socket || !this.authenticated || socket.readyState !== 1) return;
    const seen = /* @__PURE__ */ new Set();
    const prs = [];
    for (const list of this.watches.values()) {
      for (const pr of list) {
        if (seen.has(pr.key)) continue;
        seen.add(pr.key);
        prs.push(pr);
      }
    }
    this.sendRaw({
      type: "watch",
      prs: prs.map((pr) => ({
        host: pr.host,
        owner: pr.owner,
        repo: pr.repo,
        number: pr.number
      }))
    });
  }
  sendRaw(payload) {
    const socket = this.socket;
    if (!socket || socket.readyState !== 1) return;
    try {
      socket.send(JSON.stringify(payload));
    } catch (error) {
      this.log(
        "Server PR lookup failed:",
        error instanceof Error ? error.message : error
      );
    }
  }
  scheduleReconnect() {
    if (this.stopped || this.fatalAuth || this.reconnectTimer !== null) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, RECONNECT_MAX_MS);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.ensureConnected();
    }, delay);
  }
};

// src/plugins/GhHelper/meta.ts
var id = "GhHelper";
var pluginName = "GitHub PR Helper";
var description = "Shows approval counts and merged status for GitHub pull request links in Slack messages as a badge or inline link text.";
var defaultEnabled = false;
var settings = {
  mode: {
    type: "select",
    label: "Fetch mode",
    description: "Use GitHub REST requests directly or the local gh CLI bridge.",
    default: "api",
    options: [
      { value: "api", label: "GitHub REST API (no CLI)" },
      { value: "bridge", label: "Local gh CLI bridge" },
      { value: "server", label: "Remote GraphQL cache server" }
    ]
  },
  displayMode: {
    type: "select",
    label: "Visual mode",
    description: "Show a badge below the message or replace PR links with styled status badges.",
    default: "badge",
    options: [
      { value: "badge", label: "Badge below message" },
      { value: "replaceLink", label: "Replace PR link with badge" }
    ]
  },
  showBranches: {
    type: "boolean",
    label: "Show branch direction in badges",
    description: "Add the target <- source branch in smaller text beneath the status inside each badge.",
    default: false
  },
  badgeDesign: {
    type: "select",
    label: "Badge design",
    description: "Visual style for PR badges in both display modes. Pick a design here or preview and switch it in the Customize section below.",
    default: "classic",
    options: [
      { value: "classic", label: "Classic pill \u2014 repo + status + branch line" },
      { value: "approvalMeter", label: "Approval Meter Pill \u2014 glyph + approval meter" },
      { value: "ledgerChip", label: "Monospace Ledger Chip \u2014 #12 \xB7 OPEN/READY \xB7 2/2" },
      { value: "miniCard", label: "Mini PR Card \u2014 verdict + pips + branch chips" },
      { value: "splitTag", label: "Split Status Tag \u2014 solid verdict + progress count" }
    ]
  },
  token: {
    type: "text",
    label: "GitHub token (optional)",
    description: "Fine-grained or classic token for private repositories and higher rate limits. Leave blank for public repositories.",
    default: "",
    when: { setting: "mode", is: "api" }
  },
  bridgeUrl: {
    type: "text",
    label: "Local bridge URL",
    description: "Address of the local Rust bridge. Defaults to http://127.0.0.1:47821.",
    default: "http://127.0.0.1:47821",
    when: { setting: "mode", is: "bridge" }
  },
  serverUrl: {
    type: "text",
    label: "Server URL",
    description: "Base HTTP(S) URL of the remote Rust GraphQL server, e.g. https://gh-helper.example.com or http://127.0.0.1:47822. The plugin connects over WebSocket at /ws.",
    default: "http://127.0.0.1:47822",
    when: { setting: "mode", is: "server" }
  },
  serverToken: {
    type: "text",
    label: "Server auth token",
    description: "Token printed in the server startup logs. Generated and persisted by the server.",
    default: "",
    when: { setting: "mode", is: "server" }
  },
  statusCacheMinutes: {
    type: "number",
    label: "PR status cache (minutes)",
    description: "How long to reuse a non-merged PR status with fewer than 2 approvals; 2+ approval PRs are rechecked at least every 30 minutes.",
    default: 5,
    min: 1,
    max: 1440,
    when: { setting: "mode", is: "api" }
  },
  branchThresholds: {
    type: "text",
    label: "Green-review branch thresholds",
    description: 'Comma-separated branches and optional approval counts, e.g. "qa, staging, release=3". Bare branches need 1 approval; unlisted branches need 2.',
    default: "qa, staging"
  },
  hosts: {
    type: "text",
    label: "GitHub hosts",
    description: "Comma-separated GitHub hosts recognized in PR links.",
    default: "github.com"
  }
};

// src/plugins/GhHelper/replace.ts
var MRKDWN_TEXT_KEYS = { text: true, pretext: true, value: true };
var LITERAL_TYPES = { text: true, plain_text: true };
var TARGET_KEYS = {
  url: true,
  href: true,
  title_link: true,
  image_url: true,
  thumb_url: true
};
function statusForUrl(url, statuses, hosts) {
  const ref = parsePrUrl(url, hosts);
  if (!ref) return null;
  const status = statuses[ref.key];
  return status ? { ref, status } : null;
}
function replaceMrkdwnSegment(segment, statuses, hosts) {
  const matches = findPrUrlMatches(segment, hosts);
  if (!matches.length) return segment;
  let out = "";
  let last = 0;
  for (const match of matches) {
    const status = statuses[match.ref.key];
    if (!status) continue;
    out += segment.slice(last, match.start);
    out += `<${match.text}|${prLinkLabel(match.ref, status)}>`;
    last = match.end;
  }
  if (last === 0) return segment;
  return out + segment.slice(last);
}
function replaceMrkdwnToken(token, statuses, hosts) {
  const inner = token.slice(1, -1);
  const bar = inner.indexOf("|");
  const target = bar === -1 ? inner : inner.slice(0, bar);
  const entry = statusForUrl(target, statuses, hosts);
  if (!entry) return token;
  return `<${target}|${prLinkLabel(entry.ref, entry.status)}>`;
}
function replaceMrkdwnLinks(text, statuses, hosts = DEFAULT_HOSTS) {
  let out = "";
  let last = 0;
  const tokenRe = /<[^<>\n]*>/g;
  let match;
  while (match = tokenRe.exec(text)) {
    const index = match.index;
    out += replaceMrkdwnSegment(text.slice(last, index), statuses, hosts);
    out += replaceMrkdwnToken(match[0], statuses, hosts);
    last = index + match[0].length;
  }
  out += replaceMrkdwnSegment(text.slice(last), statuses, hosts);
  return out;
}
function replaceValue(value, statuses, hosts) {
  if (Array.isArray(value)) return replaceArray(value, statuses, hosts);
  if (typeof value !== "object" || value === null) return value;
  const object = value;
  if (object.type === "link" && typeof object.url === "string") {
    const entry = statusForUrl(object.url, statuses, hosts);
    if (!entry) return value;
    const label = prLinkLabel(entry.ref, entry.status);
    if (object.text === label) return value;
    return { ...object, text: label };
  }
  if (typeof object.type === "string" && LITERAL_TYPES[object.type] === true) return value;
  if (object.type === "mrkdwn" && typeof object.text === "string") {
    const text = replaceMrkdwnLinks(object.text, statuses, hosts);
    if (text === object.text) return value;
    return { ...object, text };
  }
  let next = null;
  if (typeof object.title_link === "string" && typeof object.title === "string") {
    const entry = statusForUrl(object.title_link, statuses, hosts);
    if (entry) {
      const label = prLinkLabel(entry.ref, entry.status);
      if (object.title !== label) next = { ...object, title: label };
    }
  }
  for (const [key, item] of Object.entries(object)) {
    if (TARGET_KEYS[key] === true) continue;
    if (typeof item === "string") {
      if (MRKDWN_TEXT_KEYS[key] !== true) continue;
      const out2 = replaceMrkdwnLinks(item, statuses, hosts);
      if (out2 !== item) {
        next ??= { ...object };
        next[key] = out2;
      }
      continue;
    }
    const out = replaceValue(item, statuses, hosts);
    if (out !== item) {
      next ??= { ...object };
      next[key] = out;
    }
  }
  return next ?? value;
}
function replaceArray(items, statuses, hosts) {
  let changed = false;
  const out = [];
  for (const item of items) {
    if (typeof item === "object" && item !== null && !Array.isArray(item)) {
      const element = item;
      if (element.type === "text" && typeof element.text === "string") {
        const matches = findPrUrlMatches(element.text, hosts).filter(
          (match) => statuses[match.ref.key] !== void 0
        );
        if (matches.length) {
          changed = true;
          let last = 0;
          for (const match of matches) {
            if (match.start > last) {
              out.push({ ...element, text: element.text.slice(last, match.start) });
            }
            const status = statuses[match.ref.key];
            out.push({
              type: "link",
              url: match.text,
              text: prLinkLabel(match.ref, status)
            });
            last = match.end;
          }
          if (last < element.text.length) {
            out.push({ ...element, text: element.text.slice(last) });
          }
          continue;
        }
      }
    }
    const next = replaceValue(item, statuses, hosts);
    if (next !== item) changed = true;
    out.push(next);
  }
  return changed ? out : items;
}
function replaceMessageLinks(message, statuses, hosts = DEFAULT_HOSTS) {
  const fields = {};
  for (const field of ["text", "pretext"]) {
    const value = message[field];
    if (typeof value !== "string") continue;
    const out = replaceMrkdwnLinks(value, statuses, hosts);
    if (out !== value) fields[field] = out;
  }
  for (const field of [
    "blocks",
    "blocksProcessed",
    "attachments",
    "extracts",
    "blocks_extracts",
    "blocks_extracts_typed"
  ]) {
    if (!(field in message)) continue;
    const value = message[field];
    const out = replaceValue(value, statuses, hosts);
    if (out !== value) fields[field] = out;
  }
  if (Object.keys(fields).length === 0) return message;
  return { ...message, ...fields };
}

// src/plugins/GhHelper/index.ts
var SKIP_TTL_MS = 10 * 60 * 1e3;
var BRIDGE_STATUS_TTL_MS = 2 * 60 * 1e3;
var SERVER_REFRESH_MS = 20 * 1e3;
var HIGH_APPROVAL_REFRESH_MS = 30 * 60 * 1e3;
var MERGED_TTL_MS = 30 * 24 * 60 * 60 * 1e3;
var MESSAGE_HISTORY_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1e3;
var STATUS_CACHE_MAX_ENTRIES = 1e3;
var PREVIEW_PR = {
  url: "https://github.com/acme/app/pull/12",
  host: "github.com",
  owner: "acme",
  repo: "app",
  number: 12,
  key: "preview",
  repoKey: "github.com/acme/app"
};
var PREVIEW_STATUSES = [
  {
    label: "0 approvals",
    status: { state: "open", merged: false, approvals: 0, branch: "main", sourceBranch: "feature/checkout" }
  },
  {
    label: "Ready",
    status: { state: "open", merged: false, approvals: 2, branch: "main", sourceBranch: "development" }
  },
  {
    label: "Merged",
    status: { state: "merged", merged: true, approvals: 2, branch: "main", sourceBranch: "staging" }
  }
];
var STYLE = `
.slick-gh-helper-badges {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-left: 6px;
  padding-bottom: 2px;
  vertical-align: middle;
}
.slick-gh-helper-badge,
.slick-gh-helper-link-badge {
  display: inline-flex;
  flex-direction: var(--slick-gh-flex-direction, row);
  align-items: var(--slick-gh-align, center);
  gap: var(--slick-gh-gap, 4px);
  padding: var(--slick-gh-padding, 1px 8px 1px 6px);
  border: var(--slick-gh-border-width, 1px) solid var(--slick-gh-border, rgba(128, 128, 128, 0.45));
  border-radius: var(--slick-gh-radius, 999px);
  background: var(--slick-gh-bg, rgba(128, 128, 128, 0.14));
  color: var(--slick-gh-color, inherit);
  font-family: var(--slick-gh-font-family, inherit);
  font-size: var(--slick-gh-font-size, 0.85em);
  font-weight: var(--slick-gh-font-weight, 600);
  line-height: var(--slick-gh-line-height, 1.45);
  text-decoration: none;
  vertical-align: middle;
  box-shadow: var(--slick-gh-shadow, 0 1px 0 rgba(0, 0, 0, 0.12));
  opacity: var(--slick-gh-opacity, 0.9);
  overflow: var(--slick-gh-overflow, visible);
  white-space: var(--slick-gh-white-space, nowrap);
}
.slick-gh-helper-badge:hover,
.slick-gh-helper-link-badge:hover {
  opacity: 1;
  text-decoration: none;
}
.slick-gh-helper-badge::before,
.slick-gh-helper-link-badge::before {
  content: '';
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--slick-gh-accent, #9aa4b2);
  box-shadow: 0 0 5px var(--slick-gh-accent, #9aa4b2);
}
.slick-gh-helper-badge-content {
  display: inline-flex;
  flex-direction: column;
  align-items: flex-start;
  justify-content: center;
  line-height: 1.15;
}
.slick-gh-helper-badge-label {
  line-height: inherit;
}
.slick-gh-helper-badge-repo {
  font-weight: 800;
}
.slick-gh-helper-badge-branches {
  margin-top: 1px;
  font-size: 0.78em;
  font-weight: 500;
  line-height: 1.1;
  white-space: nowrap;
}
.slick-gh-helper-badge-branch,
.slick-gh-helper-badge-branch-arrow {
  opacity: 0.78;
}
.slick-gh-helper-badge-branch--blue {
  color: #3b82f6;
  color: color-mix(in srgb, #3b82f6 68%, currentColor);
  opacity: 1;
}
.slick-gh-helper-badge-branch--yellow {
  color: #b8860b;
  color: color-mix(in srgb, #eab308 40%, currentColor);
  opacity: 1;
}
.slick-gh-helper-badge-branch--orange {
  color: #d97706;
  color: color-mix(in srgb, #f97316 68%, currentColor);
  opacity: 1;
}
.slick-gh-helper-badge-branch--red {
  color: #dc2626;
  color: color-mix(in srgb, #ef4444 68%, currentColor);
  opacity: 1;
}
.slick-gh-helper-badge:has(.slick-gh-helper-badge-content),
.slick-gh-helper-link-badge:has(.slick-gh-helper-badge-content) {
  padding: 2px 9px 2px 7px !important;
}
.slick-gh-helper-badge--zero,
.slick-gh-helper-link-badge--zero {
  --slick-gh-border: rgba(128, 128, 128, 0.42);
  --slick-gh-bg: rgba(128, 128, 128, 0.14);
  --slick-gh-opacity: 0.7;
  --slick-gh-accent: color-mix(in srgb, #9aa4b2 82%, currentColor);
}
.slick-gh-helper-badge--green,
.slick-gh-helper-link-badge--green {
  --slick-gh-accent: color-mix(in srgb, #34d058 80%, currentColor);
  --slick-gh-border: color-mix(in srgb, var(--slick-gh-accent) 68%, transparent);
  --slick-gh-bg: color-mix(in srgb, var(--slick-gh-accent) 24%, transparent);
}
.slick-gh-helper-badge--merged,
.slick-gh-helper-link-badge--merged {
  --slick-gh-accent: color-mix(in srgb, #b06cf7 80%, currentColor);
  --slick-gh-border: color-mix(in srgb, var(--slick-gh-accent) 68%, transparent);
  --slick-gh-bg: color-mix(in srgb, var(--slick-gh-accent) 24%, transparent);
}
.slick-gh-helper-link-badge {
  display: inline-flex !important;
  flex-direction: var(--slick-gh-flex-direction, row) !important;
  align-items: var(--slick-gh-align, center) !important;
  gap: var(--slick-gh-gap, 4px) !important;
  margin: 2px 2px !important;
  padding: var(--slick-gh-padding, 1px 8px 1px 6px) !important;
  border: var(--slick-gh-border-width, 1px) solid var(--slick-gh-border, rgba(128, 128, 128, 0.45)) !important;
  border-radius: var(--slick-gh-radius, 999px) !important;
  background: var(--slick-gh-bg, rgba(128, 128, 128, 0.14)) !important;
  color: var(--slick-gh-color, inherit) !important;
  font-family: var(--slick-gh-font-family, inherit) !important;
  font-size: var(--slick-gh-font-size, 0.85em) !important;
  font-weight: var(--slick-gh-font-weight, 600) !important;
  line-height: var(--slick-gh-line-height, 1.45) !important;
  text-decoration: none !important;
  vertical-align: middle;
  box-shadow: var(--slick-gh-shadow, 0 1px 0 rgba(0, 0, 0, 0.12)) !important;
  opacity: var(--slick-gh-opacity, 0.9) !important;
  overflow: var(--slick-gh-overflow, visible) !important;
  white-space: var(--slick-gh-white-space, nowrap);
}
.slick-gh-helper-link-badge > svg,
.slick-gh-helper-link-badge > img {
  display: none !important;
}
.slick-gh-helper-link-badge::after {
  content: none !important;
  display: none !important;
}
.p-rich_text_slug:has(.slick-gh-helper-link-badge),
.p-rich_text_slug:has(.slick-gh-helper-link-badge):hover {
  background: transparent !important;
  color: inherit !important;
  padding: 0 !important;
  border-radius: 0 !important;
}
.p-rich_text_slug:has(.slick-gh-helper-link-badge) svg,
.p-rich_text_slug:has(.slick-gh-helper-link-badge) img,
.p-rich_text_slug:has(.slick-gh-helper-link-badge) .c-base_entity__avatar,
.p-rich_text_slug:has(.slick-gh-helper-link-badge) .c-base_entity__avatar-container {
  display: none !important;
}
.p-rich_text_slug:has(.slick-gh-helper-link-badge) .c-base_entity__text-contents {
  display: inline !important;
  width: auto !important;
}
.p-rich_text_slug:has(.slick-gh-helper-link-badge) .p-rich_text_slug__tab_label {
  max-width: none !important;
  overflow: visible !important;
}

/* New badge designs */
.slick-gh-helper-badge[class*="--design-"]::before,
.slick-gh-helper-link-badge[class*="--design-"]::before {
  display: none;
  content: none;
}
.slick-gh-helper-badge[class*="--design-"],
.slick-gh-helper-link-badge[class*="--design-"] {
  --slick-gh-opacity: 1;
}

/* 01 \u2014 Approval Meter Pill */
.slick-gh-helper-design-meter {
  --slick-gh-padding: 4px 11px 4px 9px;
  --slick-gh-gap: 7px;
  --slick-gh-radius: 12px;
  --slick-gh-font-weight: 500;
  --slick-gh-shadow: 0 1px 0 rgba(0, 0, 0, 0.06);
}
.slick-gh-helper-meter-glyph {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border: 1.5px solid currentColor;
  border-radius: 50%;
  font-size: 10px;
  font-weight: 700;
  line-height: 1;
  opacity: 0.7;
}
.slick-gh-helper-design-meter[class*="--zero"] .slick-gh-helper-meter-glyph {
  border-style: dashed;
  opacity: 0.8;
}
.slick-gh-helper-design-meter[class*="--green"] .slick-gh-helper-meter-glyph,
.slick-gh-helper-design-meter[class*="--merged"] .slick-gh-helper-meter-glyph {
  border-color: var(--slick-gh-accent);
  color: var(--slick-gh-accent);
  opacity: 1;
}
.slick-gh-helper-meter-content {
  display: inline-flex;
  flex-direction: column;
  align-items: flex-start;
  justify-content: center;
  gap: 1px;
  line-height: 1.2;
}
.slick-gh-helper-meter-top {
  display: inline-flex;
  align-items: center;
  gap: 7px;
}
.slick-gh-helper-meter-status {
  color: inherit;
  font-weight: 450;
  opacity: 0.85;
}
.slick-gh-helper-meter {
  display: inline-flex;
  gap: 2px;
  margin-left: 2px;
}
.slick-gh-helper-meter i {
  display: block;
  width: 8px;
  height: 4px;
  border-radius: 1px;
  background: color-mix(in srgb, currentColor 40%, transparent);
}
.slick-gh-helper-meter i.on {
  background: var(--slick-gh-accent, #9aa4b2);
}
.slick-gh-helper-design-meter:not([class*="--green"]):not([class*="--merged"]) .slick-gh-helper-meter i.on {
  background: #f59e0b;
}
.slick-gh-helper-design-meter[class*="--merged"] .slick-gh-helper-meter-status {
  color: var(--slick-gh-accent);
  opacity: 1;
}
.slick-gh-helper-design-meter .slick-gh-helper-badge-branches {
  font-size: 11px;
  font-weight: 450;
  line-height: 1.25;
  letter-spacing: 0.01em;
}

/* 02 \u2014 Monospace Ledger Chip */
.slick-gh-helper-design-ledger {
  --slick-gh-padding: 0;
  --slick-gh-gap: 0;
  --slick-gh-radius: 5px;
  --slick-gh-font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  --slick-gh-font-size: 12.5px;
  --slick-gh-font-weight: 500;
  --slick-gh-line-height: 1.15;
  --slick-gh-shadow: 0 1px 0 rgba(0, 0, 0, 0.08);
  --slick-gh-overflow: hidden;
  --slick-gh-bg: rgba(128, 128, 128, 0.1);
  --slick-gh-border: rgba(128, 128, 128, 0.35);
}
.slick-gh-helper-ledger-state {
  display: inline-flex;
  align-items: center;
  padding: 5px 7px;
  background: rgba(128, 128, 128, 0.16);
  color: inherit;
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.07em;
  opacity: 0.8;
}
.slick-gh-helper-design-ledger[class*="--green"] .slick-gh-helper-ledger-state,
.slick-gh-helper-design-ledger[class*="--merged"] .slick-gh-helper-ledger-state {
  background: color-mix(in srgb, var(--slick-gh-accent) 17%, transparent);
  color: var(--slick-gh-accent);
  opacity: 1;
}
.slick-gh-helper-design-ledger .slick-gh-helper-badge-repo,
.slick-gh-helper-design-ledger .slick-gh-helper-ledger-num,
.slick-gh-helper-design-ledger .slick-gh-helper-ledger-count {
  font-weight: 650;
}
.slick-gh-helper-ledger-detail {
  display: inline-flex;
  flex-direction: column;
  justify-content: center;
  gap: 2px;
  padding: 5px 8px;
}
.slick-gh-helper-ledger-primary {
  display: inline-flex;
  align-items: baseline;
  gap: 5px;
}
.slick-gh-helper-ledger-num,
.slick-gh-helper-ledger-count {
  color: inherit;
  opacity: 0.66;
}
.slick-gh-helper-design-ledger[class*="--green"] .slick-gh-helper-ledger-count,
.slick-gh-helper-design-ledger[class*="--merged"] .slick-gh-helper-ledger-count {
  color: var(--slick-gh-accent);
  opacity: 1;
}
.slick-gh-helper-design-ledger .slick-gh-helper-badge-branches {
  font-size: 11px;
  font-weight: 500;
  line-height: 1.15;
  letter-spacing: 0;
}

/* 03 \u2014 Mini PR Card */
.slick-gh-helper-design-card {
  --slick-gh-flex-direction: column;
  --slick-gh-align: stretch;
  --slick-gh-gap: 5px;
  --slick-gh-padding: 7px 10px 7px 12px;
  --slick-gh-radius: 8px;
  --slick-gh-font-size: 13.5px;
  --slick-gh-font-weight: 500;
  --slick-gh-line-height: 1.2;
  --slick-gh-bg: color-mix(in srgb, currentColor 4%, transparent);
  --slick-gh-shadow: 0 1px 2px rgba(0, 0, 0, 0.05);
  min-width: 190px;
}
.slick-gh-helper-badge--design-card {
  border-left: 3px solid var(--slick-gh-accent, #9aa4b2);
}
.slick-gh-helper-link-badge--design-card {
  border-left: 3px solid var(--slick-gh-accent, #9aa4b2) !important;
}
.slick-gh-helper-design-card {
  box-sizing: border-box;
}
.slick-gh-helper-link-badge--design-card {
  margin: 3px 2px !important;
}
.slick-gh-helper-design-card .slick-gh-helper-badge-repo {
  font-weight: 750;
}
.slick-gh-helper-card-head {
  display: flex;
  align-items: center;
  gap: 6px;
}
.slick-gh-helper-card-dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: currentColor;
  opacity: 0.5;
}
.slick-gh-helper-design-card[class*="--green"] .slick-gh-helper-card-dot,
.slick-gh-helper-design-card[class*="--merged"] .slick-gh-helper-card-dot {
  background: var(--slick-gh-accent);
  opacity: 1;
}
.slick-gh-helper-card-num {
  color: inherit;
  font-size: 12px;
  font-weight: 500;
  opacity: 0.62;
}
.slick-gh-helper-card-verdict {
  margin-left: auto;
  padding: 2px 5px;
  border-radius: 4px;
  color: #c2410c;
  color: color-mix(in srgb, #f97316 72%, currentColor);
  background: color-mix(in srgb, #f97316 14%, transparent);
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
}
.slick-gh-helper-design-card[class*="--green"] .slick-gh-helper-card-verdict,
.slick-gh-helper-design-card[class*="--merged"] .slick-gh-helper-card-verdict {
  color: var(--slick-gh-accent);
  background: color-mix(in srgb, var(--slick-gh-accent) 15%, transparent);
}
.slick-gh-helper-card-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.slick-gh-helper-card-pips {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 3px;
}
.slick-gh-helper-card-pip {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  border: 1.5px solid currentColor;
  border-radius: 50%;
  color: transparent;
  font-size: 8px;
  font-weight: 700;
  opacity: 0.35;
}
.slick-gh-helper-card-pip--on {
  border-color: color-mix(in srgb, var(--slick-gh-accent, #9aa4b2) 72%, #111827);
  background: color-mix(in srgb, var(--slick-gh-accent, #9aa4b2) 72%, #111827);
  color: #fff;
  opacity: 1;
}
.slick-gh-helper-card-count {
  color: inherit;
  font-size: 11px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  opacity: 0.65;
}
.slick-gh-helper-card-divider {
  color: inherit;
  font-size: 10px;
  opacity: 0.4;
}
.slick-gh-helper-card-branch {
  flex: none;
  padding: 2px 6px;
  border-radius: 4px;
  background: color-mix(in srgb, currentColor 9%, transparent);
  color: inherit;
  font-size: 10.5px;
  font-weight: 600;
  white-space: nowrap;
}
.slick-gh-helper-card-branch--blue {
  color: #2563eb;
  color: color-mix(in srgb, #3b82f6 68%, currentColor);
  background: color-mix(in srgb, #3b82f6 15%, transparent);
}
.slick-gh-helper-card-branch--yellow {
  color: #b8860b;
  color: color-mix(in srgb, #eab308 40%, currentColor);
  background: color-mix(in srgb, #eab308 14%, transparent);
}
.slick-gh-helper-card-branch--orange {
  color: #d97706;
  color: color-mix(in srgb, #f97316 68%, currentColor);
  background: color-mix(in srgb, #f97316 15%, transparent);
}
.slick-gh-helper-card-branch--red {
  color: #dc2626;
  color: color-mix(in srgb, #ef4444 68%, currentColor);
  background: color-mix(in srgb, #ef4444 14%, transparent);
}

/* 04 \u2014 Split Status Tag */
.slick-gh-helper-design-split {
  --slick-gh-padding: 0;
  --slick-gh-gap: 0;
  --slick-gh-radius: 7px;
  --slick-gh-font-size: 13.5px;
  --slick-gh-font-weight: 500;
  --slick-gh-line-height: 1.1;
  --slick-gh-align: stretch;
  --slick-gh-overflow: hidden;
  --slick-gh-shadow: 0 1px 0 rgba(0, 0, 0, 0.08);
  --slick-gh-bg: transparent;
}
.slick-gh-helper-design-split .slick-gh-helper-badge-repo {
  font-size: 13.5px;
  font-weight: 700;
}
.slick-gh-helper-split-state {
  display: inline-flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  min-width: 58px;
  padding: 6px 10px;
  background: rgba(128, 128, 128, 0.14);
  color: inherit;
}
.slick-gh-helper-design-split .slick-gh-helper-split-word {
  font-size: 9.5px;
  font-weight: 800;
  letter-spacing: 0.07em;
  text-transform: uppercase;
}
.slick-gh-helper-design-split .slick-gh-helper-split-count {
  font-size: 11.5px;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
  opacity: 0.95;
}
.slick-gh-helper-design-split[class*="--zero"] .slick-gh-helper-split-state {
  background: #5c626b;
  color: #fff;
}
.slick-gh-helper-design-split[class*="--green"] .slick-gh-helper-split-state {
  background: #1f7a4d;
  color: #fff;
}
.slick-gh-helper-design-split[class*="--merged"] .slick-gh-helper-split-state {
  background: #7c3aed;
  color: #fff;
  gap: 0;
}
.slick-gh-helper-design-split[class*="--merged"] .slick-gh-helper-split-count {
  display: none;
}
.slick-gh-helper-split-body {
  display: inline-flex;
  flex-direction: column;
  justify-content: center;
  gap: 1px;
  padding: 5px 9px;
}
.slick-gh-helper-design-split .slick-gh-helper-badge-branches {
  font-size: 11px;
  font-weight: 500;
  line-height: 1.1;
}
.slick-gh-helper-customize {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 14px 16px;
  color: inherit;
  font-size: 13px;
  line-height: 1.4;
}
.slick-gh-helper-customize-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}
.slick-gh-helper-customize-label {
  flex: none;
  font-weight: 600;
}
.slick-gh-helper-customize-select {
  flex: 1 1 240px;
  min-width: 180px;
  max-width: 100%;
  padding: 6px 8px;
  border: 1px solid color-mix(in srgb, currentColor 35%, transparent);
  border-radius: 8px;
  background: color-mix(in srgb, currentColor 8%, transparent);
  color: inherit;
  font: inherit;
}
.slick-gh-helper-customize-select option {
  background: Canvas;
  color: CanvasText;
}
.slick-gh-helper-customize-hint {
  margin: 0;
  font-size: 12px;
  opacity: 0.7;
}
.slick-gh-helper-customize-preview {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 14px;
  border: 1px solid rgba(128, 128, 128, 0.25);
  border-radius: 10px;
  background: rgba(128, 128, 128, 0.06);
}
.slick-gh-helper-customize-preview-title {
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  opacity: 0.65;
}
.slick-gh-helper-customize-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  min-height: 28px;
}
.slick-gh-helper-customize-caption {
  flex: 0 0 106px;
  font-size: 12px;
  opacity: 0.75;
}
.slick-gh-helper-customize-row .slick-gh-helper-badge {
  cursor: default;
}
`;
var LookupCancelled = class extends Error {
};
function readRepoAccess(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value;
  if (record.account !== null && typeof record.account !== "string") return null;
  if (typeof record.checkedAt !== "number" || !Number.isFinite(record.checkedAt)) return null;
  return { account: record.account, checkedAt: record.checkedAt };
}
function parseStoredStatus(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const status = value;
  if (status.state !== "open" && status.state !== "closed" && status.state !== "merged" || typeof status.merged !== "boolean" || typeof status.approvals !== "number" || !Number.isFinite(status.approvals) || status.branch !== void 0 && typeof status.branch !== "string" || status.sourceBranch !== void 0 && typeof status.sourceBranch !== "string") {
    return null;
  }
  return value;
}
function messageTimestampMs(message) {
  const raw = message.ts;
  let value;
  if (typeof raw === "number") value = raw;
  else if (typeof raw === "string" && raw.trim()) value = Number(raw.trim());
  else return null;
  if (!Number.isFinite(value) || value <= 0) return null;
  return value > 1e12 ? value : value * 1e3;
}
function isOldMessage(message) {
  const timestamp = messageTimestampMs(message);
  return timestamp !== null && Date.now() - timestamp > MESSAGE_HISTORY_MAX_AGE_MS;
}
var GhHelper = class extends import_slick.SlickPlugin {
  static id = id;
  static pluginName = pluginName;
  static description = description;
  static defaultEnabled = defaultEnabled;
  static settings = settings;
  static requiredAPIs = [];
  hosts = DEFAULT_HOSTS;
  branchThresholds = parseBranchThresholds(settings.branchThresholds.default);
  showBranches = false;
  badgeDesign = "classic";
  settingsPanelCleanup = null;
  pending = /* @__PURE__ */ new Set();
  serverClient = null;
  nextServerWatchId = 1;
  lastCheckedAt = /* @__PURE__ */ new Map();
  statusMemory = /* @__PURE__ */ new Map();
  statuses = new this.api.Store({});
  request = async (url, init) => {
    try {
      return await this.api.fetch(url, init);
    } catch (error) {
      if (typeof globalThis.fetch !== "function") throw error;
      const response = await globalThis.fetch(url, init);
      return { status: response.status, body: await response.text() };
    }
  };
  usePrLookups(prs, cachedOnly = false) {
    const key = prs.map((pr) => pr.key).join("\n");
    React.useEffect(() => {
      if (this.config.mode === "server" && !cachedOnly) {
        const client = this.ensureServerClient();
        return client.watch(String(this.nextServerWatchId++), prs);
      }
      for (const pr of prs) void this.lookup(pr, false, cachedOnly);
      if (cachedOnly) return;
      const timer = setInterval(() => {
        for (const pr of prs) void this.lookup(pr, true);
      }, this.refreshIntervalMs());
      return () => clearInterval(timer);
    }, [key, cachedOnly]);
  }
  BadgeDesignCustomize = (props) => {
    const [design, setDesign] = React.useState(props.initialDesign);
    const selectId = "slick-gh-helper-design-select";
    return React.createElement(
      "div",
      { className: "slick-gh-helper-customize" },
      React.createElement(
        "div",
        { className: "slick-gh-helper-customize-head" },
        React.createElement(
          "label",
          { className: "slick-gh-helper-customize-label", htmlFor: selectId },
          "Badge design"
        ),
        React.createElement(
          "select",
          {
            id: selectId,
            className: "slick-gh-helper-customize-select",
            value: design,
            onChange: (event) => {
              const next = parseBadgeDesign(event.target.value);
              setDesign(next);
              props.onSelect(next);
            }
          },
          props.options.map(
            (option) => React.createElement("option", { key: option.value, value: option.value }, option.label)
          )
        )
      ),
      React.createElement(
        "p",
        { className: "slick-gh-helper-customize-hint" },
        "The preview updates immediately. The Badge design setting above is updated too and the plugin restarts to apply it."
      ),
      React.createElement(
        "div",
        { className: "slick-gh-helper-customize-preview" },
        React.createElement(
          "span",
          { className: "slick-gh-helper-customize-preview-title" },
          "Preview \xB7 badge below message"
        ),
        PREVIEW_STATUSES.map(
          ({ label, status }) => React.createElement(
            "div",
            { key: label, className: "slick-gh-helper-customize-row" },
            React.createElement("span", { className: "slick-gh-helper-customize-caption" }, label),
            React.createElement(
              "span",
              {
                className: badgeClass("slick-gh-helper-badge", status, props.thresholds, design),
                "aria-hidden": "true"
              },
              badgeContent(PREVIEW_PR, status, {
                design,
                showBranches: true,
                thresholds: props.thresholds
              })
            )
          )
        )
      )
    );
  };
  Badges = (props) => {
    const statuses = this.statuses.use();
    this.usePrLookups(props.prs, props.cachedOnly);
    const items = [];
    for (const pr of props.prs) {
      const status = statuses[pr.key];
      if (status) items.push({ pr, status });
    }
    if (!items.length) return null;
    return React.createElement(
      "span",
      { className: "slick-gh-helper-badges" },
      items.map(
        ({ pr, status }) => React.createElement(
          "a",
          {
            key: pr.key,
            className: badgeClass(
              "slick-gh-helper-badge",
              status,
              this.branchThresholds,
              this.badgeDesign
            ),
            href: pr.url,
            target: "_blank",
            rel: "noopener noreferrer",
            title: `${pr.repo} \u2014 ${status.state}, ${status.approvals} approval${status.approvals === 1 ? "" : "s"}`
          },
          badgeContent(pr, status, {
            design: this.badgeDesign,
            showBranches: this.showBranches,
            thresholds: this.branchThresholds
          })
        )
      )
    );
  };
  PrLink = (props) => {
    const statuses = this.statuses.use();
    const status = statuses[props.pr.key];
    if (!status) return React.createElement(props.Original, props.linkProps);
    return React.createElement(props.Original, {
      ...props.linkProps,
      className: badgeClass(
        "slick-gh-helper-link-badge",
        status,
        this.branchThresholds,
        this.badgeDesign
      ),
      children: badgeContent(props.pr, status, {
        design: this.badgeDesign,
        showBranches: this.showBranches,
        thresholds: this.branchThresholds
      }),
      title: `${props.pr.repo} \u2014 ${status.state}, ${status.approvals} approval${status.approvals === 1 ? "" : "s"}`
    });
  };
  PrSlug = (props) => {
    const statuses = this.statuses.use();
    if (!statuses[props.pr.key] || props.slugProps.label === void 0) {
      return React.createElement(props.Original, props.slugProps);
    }
    return props.slugProps.label;
  };
  RenderedMessage = (props) => {
    const statuses = this.statuses.use();
    this.usePrLookups(props.prs, props.cachedOnly);
    const replaced = replaceMessageLinks(props.message, statuses, this.hosts);
    const rowProps = replaced === props.message ? props.rowProps : { ...props.rowProps, [props.propKey]: replaced };
    return React.createElement(props.Original, rowProps);
  };
  start() {
    this.hosts = parseHosts(this.config.hosts);
    this.branchThresholds = parseBranchThresholds(
      this.config.branchThresholds === void 0 ? settings.branchThresholds.default : this.config.branchThresholds
    );
    this.showBranches = this.config.showBranches === true;
    this.badgeDesign = parseBadgeDesign(this.config.badgeDesign);
    this.api.setStyle(STYLE, "badges");
    this.settingsPanelCleanup?.();
    this.settingsPanelCleanup = this.api.settings.panel(
      () => React.createElement(this.BadgeDesignCustomize, {
        initialDesign: this.badgeDesign,
        thresholds: this.branchThresholds,
        options: settings.badgeDesign.options,
        onSelect: (design) => {
          this.badgeDesign = design;
          void this.api.settings.set("badgeDesign", design).then(
            (saved) => {
              if (!saved) this.log("Could not save badge design");
            },
            (error) => this.log("Could not save badge design", error)
          );
        }
      })
    );
    this.patchRows("MessageText");
    this.patchRows("Blocks");
    if (this.config.displayMode === "replaceLink") {
      this.patchLinkRenderer("DraggableMrkdwnLink");
      this.patchSlugRenderer("RichTextSlug");
    }
  }
  stop() {
    this.settingsPanelCleanup?.();
    this.settingsPanelCleanup = null;
    this.pending.clear();
    this.serverClient?.stop();
    this.serverClient = null;
    this.lastCheckedAt.clear();
    this.statusMemory.clear();
  }
  patchRows(name) {
    this.api.patchComponent(name, (Original) => (props) => {
      const message = props.msg ?? props.message;
      const hasBlocks = Array.isArray(message?.blocks) && message.blocks.length > 0;
      if (name === "Blocks" !== hasBlocks) return React.createElement(Original, props);
      if (!message) return React.createElement(Original, props);
      const prs = collectPrRefs(message, this.hosts);
      if (!prs.length) return React.createElement(Original, props);
      const cachedOnly = isOldMessage(message);
      if (this.config.displayMode === "replaceLink") {
        const propKey = props.msg !== void 0 && props.msg !== null ? "msg" : "message";
        return React.createElement(this.RenderedMessage, {
          Original,
          rowProps: props,
          message,
          prs,
          propKey,
          cachedOnly
        });
      }
      return React.createElement(
        React.Fragment,
        null,
        React.createElement(Original, props),
        React.createElement(this.Badges, { prs, cachedOnly })
      );
    });
  }
  patchLinkRenderer(name) {
    this.api.patchComponent(name, (Original) => (props) => {
      const rawUrl = typeof props.url === "string" ? props.url : typeof props.href === "string" ? props.href : "";
      const pr = rawUrl ? parsePrUrl(rawUrl, this.hosts) : null;
      if (!pr) return React.createElement(Original, props);
      return React.createElement(this.PrLink, {
        Original,
        linkProps: props,
        pr
      });
    });
  }
  patchSlugRenderer(name) {
    this.api.patchComponent(name, (Original) => (props) => {
      const rawUrl = typeof props.url === "string" ? props.url : typeof props.href === "string" ? props.href : "";
      const pr = rawUrl ? parsePrUrl(rawUrl, this.hosts) : null;
      if (!pr) return React.createElement(Original, props);
      return React.createElement(this.PrSlug, {
        Original,
        slugProps: props,
        pr
      });
    });
  }
  backendKey() {
    if (this.config.mode === "server") return "server";
    return this.config.mode === "bridge" ? "bridge" : `api:${authMode(this.config.token)}`;
  }
  refreshIntervalMs() {
    if (this.config.mode === "server") return SERVER_REFRESH_MS;
    if (this.config.mode === "bridge") return BRIDGE_STATUS_TTL_MS;
    const minutes = Number(this.config.statusCacheMinutes);
    return (Number.isFinite(minutes) && minutes > 0 ? minutes : 5) * 6e4;
  }
  statusTtlMs(status) {
    if (!status) return SKIP_TTL_MS;
    if (status.merged) return MERGED_TTL_MS;
    if (status.approvals >= 2) return Math.max(HIGH_APPROVAL_REFRESH_MS, this.refreshIntervalMs());
    return this.refreshIntervalMs();
  }
  rememberStatusCache(cacheKey, entry) {
    this.statusMemory.delete(cacheKey);
    this.statusMemory.set(cacheKey, entry);
    for (const oldest of this.statusMemory.keys()) {
      if (this.statusMemory.size <= STATUS_CACHE_MAX_ENTRIES) break;
      this.statusMemory.delete(oldest);
    }
  }
  async readStatusCache(cacheKey) {
    const now = Date.now();
    const memory = this.statusMemory.get(cacheKey);
    if (memory) {
      if (memory.expires > now) return memory.value;
      this.statusMemory.delete(cacheKey);
    }
    const stored = await this.api.storage.get(`cache:pr-status:${cacheKey}`, null);
    if (!this.api.isActive()) return void 0;
    if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return void 0;
    const entry = stored;
    if (typeof entry.expires !== "number" || entry.expires <= Date.now()) return void 0;
    if (entry.value === null) {
      this.rememberStatusCache(cacheKey, { value: null, expires: entry.expires });
      return null;
    }
    const status = parseStoredStatus(entry.value);
    if (!status) return void 0;
    this.rememberStatusCache(cacheKey, { value: status, expires: entry.expires });
    return status;
  }
  async writeStatusCache(cacheKey, status) {
    const entry = { value: status, expires: Date.now() + this.statusTtlMs(status) };
    this.rememberStatusCache(cacheKey, entry);
    try {
      await this.api.storage.set(`cache:pr-status:${cacheKey}`, entry);
    } catch (error) {
      this.log(
        `Failed to persist PR status cache for ${cacheKey}:`,
        error instanceof Error ? error.message : error
      );
    }
  }
  async refreshStatus(pr, cacheKey) {
    const status = await this.fetchStatus(pr);
    this.lastCheckedAt.set(cacheKey, Date.now());
    await this.writeStatusCache(cacheKey, status);
    return status;
  }
  applyFetchedStatus(prKey, status, forceRecheck) {
    if (!this.api.isActive()) return;
    if (status) {
      this.statuses.update((state) => {
        const existing = state[prKey];
        if (existing && existing.state === status.state && existing.merged === status.merged && existing.approvals === status.approvals && existing.branch === status.branch && existing.sourceBranch === status.sourceBranch) {
          return state;
        }
        return { ...state, [prKey]: status };
      });
    } else if (forceRecheck) {
      this.statuses.update((state) => {
        if (!(prKey in state)) return state;
        const next = { ...state };
        delete next[prKey];
        return next;
      });
    }
  }
  ensureServerClient() {
    if (this.serverClient) return this.serverClient;
    this.serverClient = new ServerWebSocketClient(
      String(this.config.serverUrl ?? ""),
      String(this.config.serverToken ?? ""),
      (statuses) => {
        if (!this.api.isActive()) return;
        for (const [prKey, status] of Object.entries(statuses)) {
          this.applyFetchedStatus(prKey, status, false);
          void this.writeStatusCache(`${prKey}|server`, status);
        }
      },
      (message, detail) => this.log(message, detail)
    );
    return this.serverClient;
  }
  async lookup(pr, forceRecheck = false, cachedOnly = false) {
    if (!this.api.isActive()) return;
    const current = this.statuses.get()[pr.key];
    if (forceRecheck ? !current || current.merged : current) return;
    const cacheKey = `${pr.key}|${this.backendKey()}`;
    if (cachedOnly) {
      const cached = await this.readStatusCache(cacheKey);
      if (!this.api.isActive() || !cached) return;
      if (this.statuses.get()[pr.key]) return;
      this.statuses.update((state) => ({ ...state, [pr.key]: cached }));
      return;
    }
    if (this.pending.has(pr.key)) return;
    this.pending.add(pr.key);
    try {
      if (!forceRecheck) {
        const cached = await this.readStatusCache(cacheKey);
        if (!this.api.isActive()) return;
        if (cached !== void 0) {
          const needsBranchRefresh = this.showBranches && cached !== null && !cached.sourceBranch;
          if (!needsBranchRefresh) {
            if (cached) this.applyFetchedStatus(pr.key, cached, false);
            return;
          }
        }
        const status2 = await this.refreshStatus(pr, cacheKey);
        this.applyFetchedStatus(pr.key, status2, false);
        return;
      }
      if (current.approvals >= 2) {
        const checkedAt = this.lastCheckedAt.get(cacheKey);
        const cooldown = Math.max(HIGH_APPROVAL_REFRESH_MS, this.refreshIntervalMs());
        if (checkedAt !== void 0) {
          if (Date.now() - checkedAt < cooldown) return;
        } else {
          const cached = await this.readStatusCache(cacheKey);
          if (!this.api.isActive()) return;
          if (cached !== void 0) return;
        }
      }
      const status = await this.refreshStatus(pr, cacheKey);
      this.applyFetchedStatus(pr.key, status, true);
    } catch (error) {
      if (error instanceof LookupCancelled) return;
      this.log(`PR lookup failed for ${pr.url}:`, error instanceof Error ? error.message : error);
    } finally {
      this.pending.delete(pr.key);
    }
  }
  async fetchStatus(pr) {
    const result = this.config.mode === "bridge" ? await this.fetchBridgeStatus(pr) : await fetchPrStatus(this.request, pr, this.config.token);
    if (!this.api.isActive()) throw new LookupCancelled("Plugin became inactive.");
    if (result.kind === "ok") return result.status;
    if (result.kind === "skip") return null;
    throw new Error(result.message);
  }
  async fetchBridgeStatus(pr) {
    const storageKey = `repo-account:${pr.repoKey}`;
    const saved = readRepoAccess(await this.api.storage.get(storageKey, null));
    if (!this.api.isActive()) throw new LookupCancelled("Plugin became inactive.");
    if (saved && saved.account === null && Date.now() - saved.checkedAt < SKIP_TTL_MS) {
      return { kind: "skip" };
    }
    const result = await lookupPr(this.request, this.config.bridgeUrl, {
      host: pr.host,
      owner: pr.owner,
      repo: pr.repo,
      number: pr.number,
      account: saved?.account ?? void 0
    });
    if (!this.api.isActive()) throw new LookupCancelled("Plugin became inactive.");
    if (result.kind === "ok") {
      await this.api.storage.set(storageKey, {
        account: result.account,
        checkedAt: Date.now()
      });
      return { kind: "ok", status: result.status };
    }
    if (result.kind === "no-access") {
      await this.api.storage.set(storageKey, {
        account: null,
        checkedAt: Date.now()
      });
      return { kind: "skip" };
    }
    return { kind: "error", message: result.message };
  }
};

return module.exports.default;
});

//# sourceURL=slick:///plugins/GhHelper.js
