#!/usr/bin/env node
/**
 * Private-inclusive GitHub telemetry & Swiss Editorial native README generator.
 * - Scans owned + collaborator private/public repos (including dev/staging branches)
 * - Renders 2 focused Swiss Editorial 3D animated SVGs (banner + 3D isometric skyline)
 * - Injects live native Markdown telemetry into README.md between markers
 * - Writes public-safe data/stats.json for the portfolio website (zero private repo names)
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const ASSETS_DIR = path.join(ROOT, "assets");
const DATA_DIR = path.join(ROOT, "data");
const README_PATH = path.join(ROOT, "README.md");

const TOKEN = process.env.GH_STATS_TOKEN || process.env.GITHUB_TOKEN;
const USERNAME = process.env.GH_USERNAME || "dhuharohim";
const AUTHOR_EMAILS = (process.env.GH_AUTHOR_EMAILS || "dhuhacmd@gmail.com")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const FROM_CACHE = process.argv.includes("--from-cache");

if (!TOKEN && !FROM_CACHE) {
  console.error("Missing GH_STATS_TOKEN or GITHUB_TOKEN environment variable.");
  process.exit(1);
}

const EXCLUDED_LANGS = new Set([
  "HTML",
  "CSS",
  "SCSS",
  "Less",
  "Blade",
  "Hack",
  "Makefile",
  "Dockerfile",
  "PowerShell",
  "Batchfile",
  "TeX",
  "Procfile",
  "Roff",
]);

const THEMES = {
  light: {
    paper: "#F5F3EE",
    paperAlt: "#ECE9E1",
    ink: "#111110",
    inkSoft: "#3A3A36",
    muted: "#6E6D66",
    rule: "#D5D1C8",
    ruleHeavy: "#111110",
    accent: "#E63222",
    cubeTop: "#FF5647",
    cubeLeft: "#E63222",
    cubeRight: "#B52014",
    slabTop: "#FFFFFF",
    slabLeft: "#DDD8CE",
    slabRight: "#BEB9AE",
    wire: "#111110",
    iso: [
      { top: "#E4E0D7", left: "#D5D0C5", right: "#C5C0B4" },
      { top: "#B8B4A9", left: "#9A968B", right: "#7E7A70" },
      { top: "#6A6861", left: "#4E4D47", right: "#363531" },
      { top: "#2C2B28", left: "#1A1A18", right: "#0D0D0C" },
      { top: "#FF5647", left: "#E63222", right: "#B52014" },
    ],
  },
  dark: {
    paper: "#111110",
    paperAlt: "#181816",
    ink: "#F4F2EC",
    inkSoft: "#C8C5BC",
    muted: "#84817A",
    rule: "#2B2B27",
    ruleHeavy: "#F4F2EC",
    accent: "#FF4130",
    cubeTop: "#FF6B5C",
    cubeLeft: "#FF4130",
    cubeRight: "#C22719",
    slabTop: "#2A2A26",
    slabLeft: "#1D1D1A",
    slabRight: "#141412",
    wire: "#F4F2EC",
    iso: [
      { top: "#262622", left: "#1E1E1B", right: "#161614" },
      { top: "#484741", left: "#373631", right: "#292824" },
      { top: "#7D7A71", left: "#615F58", right: "#4B4943" },
      { top: "#DEDBD2", left: "#BDB9AF", right: "#98948B" },
      { top: "#FF6B5C", left: "#FF4130", right: "#C22719" },
    ],
  },
};

async function ghGraphQL(query, variables = {}, attempt = 1) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
      "User-Agent": "dhuharohim-profile-telemetry",
    },
    body: JSON.stringify({ query, variables }),
  });
  if ((res.status === 502 || res.status === 503 || res.status === 504) && attempt < 4) {
    await new Promise((r) => setTimeout(r, attempt * 1500));
    return ghGraphQL(query, variables, attempt + 1);
  }
  if (!res.ok) throw new Error(`GraphQL HTTP ${res.status}: ${await res.text()}`);
  const json = await res.json();
  if (json.errors?.length) throw new Error(`GraphQL error: ${JSON.stringify(json.errors)}`);
  return json.data;
}

async function ghREST(endpoint) {
  const res = await fetch(`https://api.github.com${endpoint}`, {
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "dhuharohim-profile-telemetry",
    },
  });
  if (!res.ok) return null;
  return res.json();
}

async function fetchAllRepositories() {
  const repos = [];
  let cursor = null;
  let hasNext = true;
  const query = `
    query($cursor: String) {
      viewer {
        repositories(
          first: 40
          after: $cursor
          affiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER]
          isFork: false
          orderBy: { field: PUSHED_AT, direction: DESC }
        ) {
          pageInfo { hasNextPage endCursor }
          nodes {
            nameWithOwner
            isPrivate
            pushedAt
            defaultBranchRef { name }
            refs(refPrefix: "refs/heads/", first: 8) { nodes { name } }
            languages(first: 10, orderBy: { field: SIZE, direction: DESC }) {
              edges { size node { name color } }
            }
          }
        }
      }
    }
  `;
  while (hasNext) {
    const data = await ghGraphQL(query, { cursor });
    const conn = data.viewer.repositories;
    repos.push(...conn.nodes);
    hasNext = conn.pageInfo.hasNextPage;
    cursor = conn.pageInfo.endCursor;
  }
  return repos;
}

async function fetchContributionCalendar(fromIso, toIso) {
  const query = `
    query($from: DateTime!, $to: DateTime!) {
      viewer {
        contributionsCollection(from: $from, to: $to) {
          totalCommitContributions
          restrictedContributionsCount
          contributionCalendar {
            totalContributions
            weeks { contributionDays { date contributionCount } }
          }
        }
      }
    }
  `;
  const data = await ghGraphQL(query, { from: fromIso, to: toIso });
  return data.viewer.contributionsCollection;
}

async function scanMultiBranchCommits(repos, sinceIso) {
  const sinceMs = Date.parse(sinceIso);
  const recentRepos = repos.filter((r) => r.pushedAt && Date.parse(r.pushedAt) >= sinceMs);

  const seenShas = new Set();
  const dailyCounts = new Map();
  let privateCommits = 0;
  let publicCommits = 0;

  const targets = [];
  for (const repo of recentRepos) {
    const branchNames = new Set();
    if (repo.defaultBranchRef?.name) branchNames.add(repo.defaultBranchRef.name);
    for (const ref of repo.refs?.nodes || []) {
      if (/^(main|master|dev|develop|development|staging)$/i.test(ref.name)) {
        branchNames.add(ref.name);
      }
    }
    for (const branch of branchNames) targets.push({ repo, branch });
  }

  const CONCURRENCY = 8;
  let idx = 0;
  async function worker() {
    while (idx < targets.length) {
      const { repo, branch } = targets[idx++];
      for (const author of [USERNAME, ...AUTHOR_EMAILS]) {
        let page = 1;
        while (page <= 4) {
          const url = `/repos/${repo.nameWithOwner}/commits?sha=${encodeURIComponent(
            branch
          )}&author=${encodeURIComponent(author)}&since=${encodeURIComponent(
            sinceIso
          )}&per_page=100&page=${page}`;
          const list = await ghREST(url);
          if (!Array.isArray(list) || list.length === 0) break;
          for (const c of list) {
            if (!c?.sha || seenShas.has(c.sha)) continue;
            seenShas.add(c.sha);
            const dateStr = (c.commit?.author?.date || c.commit?.committer?.date || "").slice(0, 10);
            if (dateStr) dailyCounts.set(dateStr, (dailyCounts.get(dateStr) || 0) + 1);
            if (repo.isPrivate) privateCommits++;
            else publicCommits++;
          }
          if (list.length < 100) break;
          page++;
        }
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  return { totalCommits: seenShas.size, privateCommits, publicCommits, dailyCounts, activeRepos12m: recentRepos.length };
}

function computeLanguageDNA(repos) {
  const totals = new Map();
  for (const repo of repos) {
    for (const edge of repo.languages?.edges || []) {
      const name = edge.node?.name;
      if (!name || EXCLUDED_LANGS.has(name)) continue;
      totals.set(name, (totals.get(name) || 0) + edge.size);
    }
  }
  const sorted = [...totals.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
  const sum = sorted.reduce((acc, [, size]) => acc + size, 0) || 1;
  return sorted.map(([name, size]) => ({
    name,
    bytes: size,
    percent: Number(((size / sum) * 100).toFixed(1)),
  }));
}

function build52WeekCalendar(dailyCounts, calendarFallback, endDate) {
  const end = new Date(endDate);
  end.setUTCHours(0, 0, 0, 0);
  const merged = new Map(dailyCounts);
  for (const week of calendarFallback?.contributionCalendar?.weeks || []) {
    for (const day of week.contributionDays || []) {
      merged.set(day.date, Math.max(merged.get(day.date) || 0, day.contributionCount));
    }
  }
  const totalDays = 52 * 7;
  const start = new Date(end);
  start.setUTCDate(end.getUTCDate() - (totalDays - 1));

  const weeks = [];
  let activeDays = 0;
  let activeWeeks = 0;
  let totalActivity = 0;
  for (let w = 0; w < 52; w++) {
    let weekSum = 0;
    let firstIso = "";
    for (let d = 0; d < 7; d++) {
      const dt = new Date(start);
      dt.setUTCDate(start.getUTCDate() + w * 7 + d);
      const iso = dt.toISOString().slice(0, 10);
      if (d === 0) firstIso = iso;
      const count = merged.get(iso) || 0;
      weekSum += count;
      totalActivity += count;
      if (count > 0) activeDays++;
    }
    if (weekSum > 0) activeWeeks++;
    weeks.push({ start: firstIso, total: weekSum });
  }
  return { weeks, activeDays, activeWeeks, totalActivity };
}

function esc(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function fmtNum(n) {
  return Number(n).toLocaleString("en-US");
}

function isoBox(cx, baseY, rx, ry, h, colors, cls = "", style = "") {
  const topY = baseY - h;
  const topPts = `${cx.toFixed(1)},${(topY - ry).toFixed(1)} ${(cx + rx).toFixed(1)},${topY.toFixed(1)} ${cx.toFixed(1)},${(topY + ry).toFixed(1)} ${(cx - rx).toFixed(1)},${topY.toFixed(1)}`;
  const leftPts = `${(cx - rx).toFixed(1)},${topY.toFixed(1)} ${cx.toFixed(1)},${(topY + ry).toFixed(1)} ${cx.toFixed(1)},${(baseY + ry).toFixed(1)} ${(cx - rx).toFixed(1)},${baseY.toFixed(1)}`;
  const rightPts = `${cx.toFixed(1)},${(topY + ry).toFixed(1)} ${(cx + rx).toFixed(1)},${topY.toFixed(1)} ${(cx + rx).toFixed(1)},${baseY.toFixed(1)} ${cx.toFixed(1)},${(baseY + ry).toFixed(1)}`;
  const clsAttr = cls ? ` class="${cls}"` : "";
  const styleAttr = style ? ` style="${style}"` : "";
  return `<g${clsAttr}${styleAttr}>
      <polygon points="${leftPts}" fill="${colors.left}"/>
      <polygon points="${rightPts}" fill="${colors.right}"/>
      <polygon points="${topPts}" fill="${colors.top}"/>
    </g>`;
}

/**
 * Compact Swiss Editorial 3D Masthead Banner (880x192)
 */
function renderBannerSVG(stats, themeName) {
  const t = THEMES[themeName];
  const W = 880;
  const H = 192;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" fill="none" role="img" aria-label="Muhammad Dhuha Rohim - Swiss Editorial Banner">
  <style>
    @keyframes floatCube { 0%, 100% { transform: translateY(0px); } 50% { transform: translateY(-6px); } }
    @keyframes floatMid { 0%, 100% { transform: translateY(0px); } 50% { transform: translateY(-3px); } }
    @keyframes pulseDot { 0%, 100% { opacity: 1; } 50% { opacity: 0.3; } }
    @keyframes dashOrbit { from { stroke-dashoffset: 0; } to { stroke-dashoffset: -48; } }
    .cube-float { animation: floatCube 4s ease-in-out infinite; }
    .slab-float { animation: floatMid 4s ease-in-out 0.35s infinite; }
    .live-dot { animation: pulseDot 2s ease-in-out infinite; }
    .orbit-ring { animation: dashOrbit 6s linear infinite; }
  </style>

  <rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" fill="${t.paper}" stroke="${t.ruleHeavy}" stroke-width="1"/>
  <rect x="1" y="1" width="${W - 2}" height="4" fill="${t.accent}"/>

  <!-- Masthead Strip -->
  <rect x="28" y="17" width="8" height="8" fill="${t.accent}"/>
  <text x="44" y="24.5" fill="${t.ink}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="9.5" font-weight="700" letter-spacing="0.1em">SWISS EDITION 2026 · PRIVATE TELEMETRY VERIFIED</text>
  <circle class="live-dot" cx="378" cy="21" r="3" fill="${t.accent}"/>
  <text x="852" y="24.5" text-anchor="end" fill="${t.muted}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="9.5" font-weight="600">INDONESIA (UTC+7) · ${esc(stats.generatedDate)}</text>
  <line x1="1" y1="36" x2="${W - 1}" y2="36" stroke="${t.rule}"/>

  <!-- Left Typography -->
  <text x="28" y="92" fill="${t.ink}" font-family="'Helvetica Neue', Helvetica, Arial, sans-serif" font-size="42" font-weight="800" letter-spacing="-0.035em">MUHAMMAD DHUHA ROHIM</text>
  <text x="28" y="122" fill="${t.accent}" font-family="'Helvetica Neue', Helvetica, Arial, sans-serif" font-size="14.5" font-weight="700" letter-spacing="0.02em">SOFTWARE ENGINEER  /  IT PROJECT MANAGER @ ZESTHA VUTURA</text>
  <text x="28" y="148" fill="${t.inkSoft}" font-family="'Helvetica Neue', Helvetica, Arial, sans-serif" font-size="13">Building internal ERP SaaS (HPZ One), multi-vendor commerce &amp; mobile systems.</text>
  <text x="28" y="170" fill="${t.muted}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="10.5">${fmtNum(stats.commits12m)} commits (12m) · ${stats.privateRepos}/${stats.totalRepos} private repos (${stats.privateRatio}%) · ${stats.activeWeeks}/52 active weeks</text>

  <!-- Right 3D Kinetic Swiss Sculpture -->
  <line x1="650" y1="36" x2="650" y2="${H - 1}" stroke="${t.rule}"/>
  <line x1="690" y1="114" x2="840" y2="114" stroke="${t.rule}" stroke-dasharray="2 3"/>
  <line x1="765" y1="48" x2="765" y2="178" stroke="${t.rule}" stroke-dasharray="2 3"/>
  <ellipse class="orbit-ring" cx="765" cy="122" rx="64" ry="28" stroke="${t.wire}" stroke-opacity="0.24" stroke-width="1" stroke-dasharray="4 4"/>
  ${isoBox(765, 152, 44, 20, 8, { top: t.slabTop, left: t.slabLeft, right: t.slabRight })}
  ${isoBox(765, 128, 32, 15, 10, { top: t.iso[2].top, left: t.iso[2].left, right: t.iso[2].right }, "slab-float")}
  ${isoBox(765, 102, 20, 9.5, 20, { top: t.cubeTop, left: t.cubeLeft, right: t.cubeRight }, "cube-float")}
</svg>`;
}

/**
 * Focused 3D Isometric 52-Week Activity City (880x270)
 */
function renderSkyline3DSVG(stats, themeName) {
  const t = THEMES[themeName];
  const W = 880;
  const H = 270;

  const weeks = stats.calendar.weeks;
  const maxWeek = Math.max(1, ...weeks.map((w) => w.total));

  const originX = 248;
  const originY = 122;
  const colDx = 42;
  const colDy = 4.2;
  const rowDx = -34;
  const rowDy = 24;
  const rx = 14.5;
  const ry = 7.2;

  const stageTop = `${(originX - 24).toFixed(1)},${(originY - 12).toFixed(1)}`;
  const stageRight = `${(originX + 12 * colDx + 26).toFixed(1)},${(originY + 12 * colDy - 4).toFixed(1)}`;
  const stageBottom = `${(originX + 12 * colDx + 3 * rowDx + 24).toFixed(1)},${(originY + 12 * colDy + 3 * rowDy + 18).toFixed(1)}`;
  const stageLeft = `${(originX + 3 * rowDx - 26).toFixed(1)},${(originY + 3 * rowDy + 10).toFixed(1)}`;

  const quarterTags = ["Q1", "Q2", "Q3", "Q4"]
    .map((q, r) => {
      const qx = originX + r * rowDx - 50;
      const qy = originY + r * rowDy + 6;
      return `<text x="${qx.toFixed(1)}" y="${qy.toFixed(1)}" text-anchor="end" fill="${t.muted}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="9.5" font-weight="600">${q}</text>`;
    })
    .join("\n    ");

  const towers = [];
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 13; c++) {
      const idx = r * 13 + c;
      const week = weeks[idx] || { total: 0 };
      const ratio = week.total / maxWeek;
      const h = week.total === 0 ? 4 : Math.max(9, Math.round(Math.pow(ratio, 0.65) * 84));
      let level = 0;
      if (week.total > 0) {
        if (ratio >= 0.55) level = 4;
        else if (ratio >= 0.28) level = 3;
        else if (ratio >= 0.14) level = 2;
        else level = 1;
      }
      const cx = originX + c * colDx + r * rowDx;
      const baseY = originY + c * colDy + r * rowDy;
      const delay = ((c * 0.08 + r * 0.22) % 3.2).toFixed(2);
      const cls = level === 4 ? "iso-peak" : level >= 2 ? "iso-breathe" : "";
      towers.push(isoBox(cx, baseY, rx, ry, h, t.iso[level], cls, `animation-delay:${delay}s;`));
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" fill="none" role="img" aria-label="52-Week 3D Isometric Engineering Activity Skyline">
  <style>
    @keyframes isoBreathe { 0%, 100% { transform: translateY(0px); } 50% { transform: translateY(-2.5px); } }
    @keyframes isoPeak { 0%, 100% { transform: translateY(0px); } 50% { transform: translateY(-5px); } }
    .iso-breathe { animation: isoBreathe 4.8s ease-in-out infinite; }
    .iso-peak { animation: isoPeak 3.2s ease-in-out infinite; }
  </style>

  <rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" fill="${t.paper}" stroke="${t.ruleHeavy}" stroke-width="1"/>
  <text x="28" y="24" fill="${t.muted}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="9.5" font-weight="700" letter-spacing="0.1em">52-WEEK 3D ISOMETRIC VELOCITY — PRIVATE + PUBLIC + DEV BRANCHES</text>
  <rect x="716" y="11" width="136" height="19" fill="${t.accent}"/>
  <text x="784" y="24" text-anchor="middle" fill="#FFFFFF" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="9.5" font-weight="700" letter-spacing="0.06em">PEAK ${maxWeek} / WK</text>
  <line x1="1" y1="36" x2="${W - 1}" y2="36" stroke="${t.rule}"/>

  <polygon points="${stageTop} ${stageRight} ${stageBottom} ${stageLeft}" fill="${t.paperAlt}" stroke="${t.rule}" stroke-width="1"/>
  <g>${quarterTags}</g>
  <g>${towers.join("\n    ")}</g>

  <text x="28" y="256" fill="${t.muted}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="9.5">Q1 (OLDEST) → Q4 (LATEST) · 4 QUARTERS × 13 WEEKS · HEIGHT = WEEKLY COMMIT VOLUME</text>
  <rect x="742" y="248" width="10" height="8" fill="${t.iso[0].left}"/>
  <rect x="756" y="248" width="10" height="8" fill="${t.iso[1].left}"/>
  <rect x="770" y="248" width="10" height="8" fill="${t.iso[2].left}"/>
  <rect x="784" y="248" width="10" height="8" fill="${t.iso[3].left}"/>
  <rect x="798" y="248" width="10" height="8" fill="${t.iso[4].left}"/>
  <text x="852" y="256" text-anchor="end" fill="${t.muted}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="9.5">PEAK</text>
</svg>`;
}

function makeUnicodeBar(percent, width = 22) {
  const filled = Math.max(percent > 0 ? 1 : 0, Math.round((percent / 100) * width));
  return "█".repeat(filled) + "░".repeat(Math.max(0, width - filled));
}

function updateReadmeTelemetry(stats) {
  if (!fs.existsSync(README_PATH)) return;
  const current = fs.readFileSync(README_PATH, "utf8");
  const privCommitPct = Math.round(
    (stats.privateCommits12m / Math.max(1, stats.commits12m)) * 100
  );

  const langLines = stats.languages
    .map((l) => {
      const name = l.name.padEnd(11, " ");
      const bar = makeUnicodeBar(l.percent, 24);
      const pct = `${l.percent.toFixed(1)}%`.padStart(6, " ");
      return `${name} ${bar} ${pct}`;
    })
    .join("\n");

  const block = `<!-- TELEMETRY:START -->
| Total Commits (12m) | Private Commits | Delivery Cadence | Repositories |
| :--- | :--- | :--- | :--- |
| **${fmtNum(stats.commits12m)}** *(incl. \`dev\` & \`staging\`)* | **${fmtNum(stats.privateCommits12m)}** *(${privCommitPct}% of yearly output)* | **${stats.activeWeeks} / 52 wks** *(${stats.activeDays} active days)* | **${fmtNum(stats.totalRepos)}** *(${stats.privateRepos} private · ${stats.publicRepos} public)* |

\`\`\`text
LANGUAGE DNA (${stats.totalRepos} REPOS · OWNED + COLLABORATOR)
────────────────────────────────────────────────
${langLines}

PRIVATE CODEBASE RATIO
${makeUnicodeBar(stats.privateRatio, 36)}  ${stats.privateRatio}% (${stats.privateRepos}/${stats.totalRepos})
Synced: ${stats.generatedDate} · Zero confidential repo names exposed
\`\`\`
<!-- TELEMETRY:END -->`;

  const updated = current.replace(
    /<!-- TELEMETRY:START -->[\s\S]*?<!-- TELEMETRY:END -->/,
    block
  );
  fs.writeFileSync(README_PATH, updated);
}

async function main() {
  let stats;
  if (FROM_CACHE) {
    stats = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "stats.json"), "utf8"));
  } else {
    const now = new Date();
    const oneYearAgo = new Date(now);
    oneYearAgo.setUTCFullYear(now.getUTCFullYear() - 1);
    const fromIso = oneYearAgo.toISOString();
    const toIso = now.toISOString();

    console.log(`Fetching repositories for @${USERNAME}...`);
    const repos = await fetchAllRepositories();
    const privateRepos = repos.filter((r) => r.isPrivate).length;
    const publicRepos = repos.length - privateRepos;
    const privateRatio = Math.round((privateRepos / Math.max(1, repos.length)) * 100);

    console.log(`Found ${repos.length} non-fork repos (${privateRepos} private, ${publicRepos} public).`);
    console.log("Scanning multi-branch commit history (last 12 months)...");

    const [branchScan, calFallback] = await Promise.all([
      scanMultiBranchCommits(repos, fromIso),
      fetchContributionCalendar(fromIso, toIso),
    ]);

    const languages = computeLanguageDNA(repos);
    const calendar = build52WeekCalendar(branchScan.dailyCounts, calFallback, now);
    const commits12m = Math.max(branchScan.totalCommits, calendar.totalActivity);
    const privateCommits12m = Math.max(
      branchScan.privateCommits,
      calFallback?.restrictedContributionsCount || 0
    );

    stats = {
      username: USERNAME,
      name: "Muhammad Dhuha Rohim",
      role: "Software Engineer & IT Project Manager @ Zestha Vutura",
      generatedAt: toIso,
      generatedDate: toIso.slice(0, 10),
      totalRepos: repos.length,
      privateRepos,
      publicRepos,
      privateRatio,
      activeRepos12m: branchScan.activeRepos12m,
      commits12m,
      privateCommits12m,
      publicCommits12m: Math.max(0, commits12m - privateCommits12m),
      activeWeeks: calendar.activeWeeks,
      activeDays: calendar.activeDays,
      languages,
      calendar: { weeks: calendar.weeks },
    };

    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(path.join(DATA_DIR, "stats.json"), JSON.stringify(stats, null, 2) + "\n");
  }

  fs.mkdirSync(ASSETS_DIR, { recursive: true });
  for (const mode of ["dark", "light"]) {
    fs.writeFileSync(path.join(ASSETS_DIR, `banner-${mode}.svg`), renderBannerSVG(stats, mode));
    fs.writeFileSync(path.join(ASSETS_DIR, `skyline-3d-${mode}.svg`), renderSkyline3DSVG(stats, mode));
  }

  updateReadmeTelemetry(stats);
  console.log(`Updated native README.md + Swiss Editorial 3D SVGs! Commits (12m): ${stats.commits12m}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
