#!/usr/bin/env node
/**
 * Private-inclusive GitHub telemetry & Obsidian Editorial SVG generator.
 * Queries owned + collaborator private/public repositories (including active
 * non-default branches like `dev`) and renders dark/light SVGs + data/stats.json
 * without ever exposing confidential repository names.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const ASSETS_DIR = path.join(ROOT, "assets");
const DATA_DIR = path.join(ROOT, "data");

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

// Non-programming markup/noise excluded from Language DNA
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

const LANG_COLORS = {
  TypeScript: "#38BDF8",
  PHP: "#818CF8",
  JavaScript: "#FBBF24",
  Dart: "#2DD4BF",
  Go: "#22D3EE",
  Python: "#A78BFA",
  SQL: "#60A5FA",
  Shell: "#94A3B8",
  Astro: "#FB923C",
  Vue: "#34D399",
  Kotlin: "#C084FC",
};

const THEMES = {
  dark: {
    bg: "#0B0F17",
    surface: "#111827",
    surfaceAlt: "#0F1623",
    border: "#1F2937",
    borderAccent: "#2A3950",
    text: "#F8FAFC",
    textSecondary: "#CBD5E1",
    muted: "#94A3B8",
    dim: "#64748B",
    cyan: "#38BDF8",
    indigo: "#818CF8",
    emerald: "#34D399",
    gridDot: "#1E293B",
    barBg: "#1E293B",
    pillBg: "#0F2233",
    pillBorder: "#1E3A5F",
    pillText: "#7DD3FC",
    skyBase: "#162032",
    skyRamp: ["#1E293B", "#1E3A5F", "#0284C7", "#38BDF8", "#818CF8"],
  },
  light: {
    bg: "#FFFFFF",
    surface: "#F8FAFC",
    surfaceAlt: "#F1F5F9",
    border: "#E2E8F0",
    borderAccent: "#CBD5E1",
    text: "#0F172A",
    textSecondary: "#334155",
    muted: "#64748B",
    dim: "#94A3B8",
    cyan: "#0284C7",
    indigo: "#4F46E5",
    emerald: "#059669",
    gridDot: "#CBD5E1",
    barBg: "#E2E8F0",
    pillBg: "#EFF6FF",
    pillBorder: "#BFDBFE",
    pillText: "#0369A1",
    skyBase: "#E2E8F0",
    skyRamp: ["#E2E8F0", "#BAE6FD", "#38BDF8", "#0284C7", "#4F46E5"],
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
  if (!res.ok) {
    throw new Error(`GraphQL HTTP ${res.status}: ${await res.text()}`);
  }
  const json = await res.json();
  if (json.errors?.length) {
    throw new Error(`GraphQL error: ${JSON.stringify(json.errors)}`);
  }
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
  if (res.status === 404 || res.status === 409 || res.status === 422) {
    return null;
  }
  if (!res.ok) {
    return null;
  }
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
            refs(refPrefix: "refs/heads/", first: 8) {
              nodes { name }
            }
            languages(first: 10, orderBy: { field: SIZE, direction: DESC }) {
              edges {
                size
                node { name color }
              }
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
          totalPullRequestContributions
          contributionCalendar {
            totalContributions
            weeks {
              contributionDays {
                date
                contributionCount
              }
            }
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
  const recentRepos = repos.filter(
    (r) => r.pushedAt && Date.parse(r.pushedAt) >= sinceMs
  );

  const seenShas = new Set();
  const dailyCounts = new Map();
  let privateCommits = 0;
  let publicCommits = 0;

  // Pick up to 3 relevant branches per active repo: default + dev/develop/staging
  const targets = [];
  for (const repo of recentRepos) {
    const branchNames = new Set();
    if (repo.defaultBranchRef?.name) branchNames.add(repo.defaultBranchRef.name);
    for (const ref of repo.refs?.nodes || []) {
      if (/^(main|master|dev|develop|development|staging)$/i.test(ref.name)) {
        branchNames.add(ref.name);
      }
    }
    for (const branch of branchNames) {
      targets.push({ repo, branch });
    }
  }

  // Concurrency-limited fetch
  const CONCURRENCY = 8;
  let idx = 0;

  async function worker() {
    while (idx < targets.length) {
      const current = targets[idx++];
      const { repo, branch } = current;
      const authorQueries = [USERNAME, ...AUTHOR_EMAILS];

      for (const author of authorQueries) {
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
            const dateStr = (
              c.commit?.author?.date ||
              c.commit?.committer?.date ||
              ""
            ).slice(0, 10);
            if (dateStr) {
              dailyCounts.set(dateStr, (dailyCounts.get(dateStr) || 0) + 1);
            }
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

  return {
    totalCommits: seenShas.size,
    privateCommits,
    publicCommits,
    dailyCounts,
    activeRepos12m: recentRepos.length,
  };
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

  const sorted = [...totals.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6);

  const sum = sorted.reduce((acc, [, size]) => acc + size, 0) || 1;
  return sorted.map(([name, size]) => ({
    name,
    bytes: size,
    percent: Number(((size / sum) * 100).toFixed(1)),
    color: LANG_COLORS[name] || "#94A3B8",
  }));
}

function build52WeekCalendar(dailyCounts, calendarFallback, endDate) {
  // Align to 52 full weeks ending on Saturday of current week (or endDate)
  const end = new Date(endDate);
  end.setUTCHours(0, 0, 0, 0);

  // Merge GitHub calendar fallback (takes max per day so PR/issue/private contributions aren't lost)
  const merged = new Map(dailyCounts);
  for (const week of calendarFallback?.contributionCalendar?.weeks || []) {
    for (const day of week.contributionDays || []) {
      const prev = merged.get(day.date) || 0;
      merged.set(day.date, Math.max(prev, day.contributionCount));
    }
  }

  const totalDays = 52 * 7;
  const start = new Date(end);
  start.setUTCDate(end.getUTCDate() - (totalDays - 1));

  const weeks = [];
  let activeDays = 0;
  let activeWeeks = 0;
  let maxDay = 0;
  let totalActivity = 0;

  for (let w = 0; w < 52; w++) {
    const days = [];
    let weekSum = 0;
    for (let d = 0; d < 7; d++) {
      const dt = new Date(start);
      dt.setUTCDate(start.getUTCDate() + w * 7 + d);
      const iso = dt.toISOString().slice(0, 10);
      const count = merged.get(iso) || 0;
      days.push({ date: iso, count });
      weekSum += count;
      totalActivity += count;
      if (count > 0) activeDays++;
      if (count > maxDay) maxDay = count;
    }
    if (weekSum > 0) activeWeeks++;
    weeks.push({ days, total: weekSum });
  }

  return { weeks, activeDays, activeWeeks, maxDay, totalActivity };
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

function renderHeroSVG(stats, themeName) {
  const t = THEMES[themeName];
  const W = 880;
  const H = 206;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" fill="none" role="img" aria-label="Muhammad Dhuha Rohim - Software Engineer and IT Project Manager at Zestha Vutura">
  <defs>
    <linearGradient id="accentBar" x1="0" y1="0" x2="${W}" y2="0" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="${t.cyan}"/>
      <stop offset="55%" stop-color="${t.indigo}"/>
      <stop offset="100%" stop-color="${t.cyan}" stop-opacity="0.15"/>
    </linearGradient>
    <radialGradient id="heroGlow" cx="85%" cy="15%" r="55%">
      <stop offset="0%" stop-color="${t.cyan}" stop-opacity="${themeName === "dark" ? "0.14" : "0.08"}"/>
      <stop offset="60%" stop-color="${t.indigo}" stop-opacity="${themeName === "dark" ? "0.06" : "0.03"}"/>
      <stop offset="100%" stop-color="${t.bg}" stop-opacity="0"/>
    </radialGradient>
    <pattern id="dotGrid" width="24" height="24" patternUnits="userSpaceOnUse">
      <circle cx="2" cy="2" r="1" fill="${t.gridDot}" opacity="${themeName === "dark" ? "0.7" : "0.55"}"/>
    </pattern>
  </defs>

  <rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="14" fill="${t.bg}" stroke="${t.border}"/>
  <rect x="1" y="1" width="${W - 2}" height="${H - 2}" rx="13.5" fill="url(#dotGrid)"/>
  <rect x="1" y="1" width="${W - 2}" height="${H - 2}" rx="13.5" fill="url(#heroGlow)"/>
  <rect x="1" y="1" width="${W - 2}" height="3" rx="1.5" fill="url(#accentBar)"/>

  <!-- Status Pill -->
  <rect x="32" y="28" width="292" height="24" rx="12" fill="${t.pillBg}" stroke="${t.pillBorder}"/>
  <circle cx="46" cy="40" r="3.5" fill="${t.emerald}"/>
  <text x="58" y="44" fill="${t.pillText}" font-family="'SF Mono', ui-monospace, Menlo, Consolas, monospace" font-size="10.5" font-weight="600" letter-spacing="0.06em">PRIVATE TELEMETRY VERIFIED · LIVE</text>

  <!-- Main Heading -->
  <text x="32" y="92" fill="${t.text}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, Helvetica, Arial, sans-serif" font-size="32" font-weight="700" letter-spacing="-0.02em">Muhammad Dhuha Rohim</text>

  <!-- Dual Role -->
  <text x="32" y="121" fill="${t.cyan}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, Helvetica, Arial, sans-serif" font-size="15.5" font-weight="600">Software Engineer</text>
  <text x="175" y="121" fill="${t.dim}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, sans-serif" font-size="15.5">·</text>
  <text x="190" y="121" fill="${t.indigo}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, Helvetica, Arial, sans-serif" font-size="15.5" font-weight="600">IT Project Manager @ Zestha Vutura</text>

  <!-- Tagline -->
  <text x="32" y="150" fill="${t.muted}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, Helvetica, Arial, sans-serif" font-size="13.5">Building internal ERP SaaS, multi-vendor commerce, and cross-platform mobile systems.</text>
  <text x="32" y="172" fill="${t.dim}" font-family="'SF Mono', ui-monospace, Menlo, Consolas, monospace" font-size="11">Private-first workflow — verified metrics below include private &amp; dev branches.</text>

  <!-- Right Spec Box -->
  <rect x="626" y="28" width="222" height="148" rx="10" fill="${t.surface}" stroke="${t.border}"/>
  <text x="642" y="50" fill="${t.dim}" font-family="'SF Mono', ui-monospace, Menlo, Consolas, monospace" font-size="10" font-weight="600" letter-spacing="0.08em">PROFILE // METADATA</text>
  <line x1="642" y1="60" x2="832" y2="60" stroke="${t.border}"/>

  <text x="642" y="82" fill="${t.dim}" font-family="'SF Mono', ui-monospace, Menlo, Consolas, monospace" font-size="10.5">BASE</text>
  <text x="706" y="82" fill="${t.textSecondary}" font-family="'SF Mono', ui-monospace, Menlo, Consolas, monospace" font-size="11" font-weight="600">Indonesia (UTC+7)</text>

  <text x="642" y="106" fill="${t.dim}" font-family="'SF Mono', ui-monospace, Menlo, Consolas, monospace" font-size="10.5">FOCUS</text>
  <text x="706" y="106" fill="${t.textSecondary}" font-family="'SF Mono', ui-monospace, Menlo, Consolas, monospace" font-size="11" font-weight="600">ERP · SaaS · Mobile</text>

  <text x="642" y="130" fill="${t.dim}" font-family="'SF Mono', ui-monospace, Menlo, Consolas, monospace" font-size="10.5">PRIVATE</text>
  <text x="706" y="130" fill="${t.cyan}" font-family="'SF Mono', ui-monospace, Menlo, Consolas, monospace" font-size="11" font-weight="700">${stats.privateRepos} / ${stats.totalRepos} repos (${stats.privateRatio}%)</text>

  <text x="642" y="154" fill="${t.dim}" font-family="'SF Mono', ui-monospace, Menlo, Consolas, monospace" font-size="10.5">SYNCED</text>
  <text x="706" y="154" fill="${t.muted}" font-family="'SF Mono', ui-monospace, Menlo, Consolas, monospace" font-size="10.5">${esc(stats.generatedDate)}</text>
</svg>`;
}

function renderTelemetrySVG(stats, themeName) {
  const t = THEMES[themeName];
  const W = 880;
  const H = 248;

  // Segmented language bar (right panel)
  const barX = 468;
  const barY = 66;
  const barW = 380;
  const barH = 10;
  let offset = 0;
  const segments = stats.languages
    .map((lang, idx) => {
      const w =
        idx === stats.languages.length - 1
          ? Math.max(0, barW - offset)
          : Math.max(4, Math.round((lang.percent / 100) * barW));
      const rect = `<rect x="${barX + offset}" y="${barY}" width="${Math.max(
        0,
        w - 2
      )}" height="${barH}" rx="3" fill="${lang.color}"/>`;
      offset += w;
      return rect;
    })
    .join("\n    ");

  const langRows = stats.languages
    .map((lang, i) => {
      const y = 102 + i * 23;
      const trackW = 148;
      const fillW = Math.max(4, Math.round((lang.percent / 100) * trackW));
      return `
    <circle cx="474" cy="${y - 4}" r="4" fill="${lang.color}"/>
    <text x="488" y="${y}" fill="${t.textSecondary}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, sans-serif" font-size="12.5" font-weight="600">${esc(lang.name)}</text>
    <rect x="616" y="${y - 8}" width="${trackW}" height="6" rx="3" fill="${t.barBg}"/>
    <rect x="616" y="${y - 8}" width="${fillW}" height="6" rx="3" fill="${lang.color}"/>
    <text x="848" y="${y}" text-anchor="end" fill="${t.muted}" font-family="'SF Mono', ui-monospace, Menlo, Consolas, monospace" font-size="11.5" font-weight="600">${lang.percent.toFixed(1)}%</text>`;
    })
    .join("");

  const kpis = [
    {
      label: "COMMITS (12M)",
      value: fmtNum(stats.commits12m),
      sub: `${fmtNum(stats.privateCommits12m)} private · incl. dev`,
      color: t.cyan,
      x: 32,
      y: 66,
    },
    {
      label: "REPOSITORIES",
      value: fmtNum(stats.totalRepos),
      sub: `${stats.privateRepos} private · ${stats.publicRepos} public`,
      color: t.indigo,
      x: 232,
      y: 66,
    },
    {
      label: "PRIVATE CODEBASE",
      value: `${stats.privateRatio}%`,
      sub: `${stats.activeRepos12m} active repos (12m)`,
      color: t.emerald,
      x: 32,
      y: 152,
    },
    {
      label: "DELIVERY CADENCE",
      value: `${stats.activeWeeks}/52w`,
      sub: `${stats.activeDays} active coding days`,
      color: t.text,
      x: 232,
      y: 152,
    },
  ];

  const kpiCards = kpis
    .map(
      (k) => `
  <rect x="${k.x}" y="${k.y}" width="186" height="72" rx="10" fill="${t.surface}" stroke="${t.border}"/>
  <text x="${k.x + 14}" y="${k.y + 20}" fill="${t.dim}" font-family="'SF Mono', ui-monospace, Menlo, Consolas, monospace" font-size="9.5" font-weight="600" letter-spacing="0.08em">${esc(k.label)}</text>
  <text x="${k.x + 14}" y="${k.y + 46}" fill="${k.color}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, sans-serif" font-size="22" font-weight="700" letter-spacing="-0.02em">${esc(k.value)}</text>
  <text x="${k.x + 14}" y="${k.y + 62}" fill="${t.muted}" font-family="'SF Mono', ui-monospace, Menlo, Consolas, monospace" font-size="10">${esc(k.sub)}</text>`
    )
    .join("");

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" fill="none" role="img" aria-label="Engineering Telemetry and Language DNA across all private and public repositories">
  <rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="14" fill="${t.bg}" stroke="${t.border}"/>

  <!-- Left Header -->
  <text x="32" y="38" fill="${t.text}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, sans-serif" font-size="13.5" font-weight="700" letter-spacing="0.02em">ENGINEERING TELEMETRY</text>
  <text x="32" y="53" fill="${t.dim}" font-family="'SF Mono', ui-monospace, Menlo, Consolas, monospace" font-size="10.5">Owned + Collaborator · All Active Branches</text>

  ${kpiCards}

  <!-- Vertical Divider -->
  <line x1="444" y1="24" x2="444" y2="${H - 24}" stroke="${t.border}"/>

  <!-- Right Header -->
  <text x="468" y="38" fill="${t.text}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, sans-serif" font-size="13.5" font-weight="700" letter-spacing="0.02em">LANGUAGE DNA</text>
  <text x="468" y="53" fill="${t.dim}" font-family="'SF Mono', ui-monospace, Menlo, Consolas, monospace" font-size="10.5">Weighted Codebase Footprint (${stats.totalRepos} Repos)</text>

  <g>
    ${segments}
  </g>
  <g>${langRows}
  </g>
</svg>`;
}

function renderSkylineSVG(stats, themeName) {
  const t = THEMES[themeName];
  const W = 880;
  const H = 228;

  // Render 52-week isometric bar skyline
  const weeks = stats.calendar.weeks;
  const maxWeek = Math.max(1, ...weeks.map((w) => w.total));

  const chartLeft = 36;
  const chartBottom = 188;
  const colW = 15.5;
  const maxBarH = 104;

  const bars = weeks
    .map((week, i) => {
      const x = chartLeft + i * colW;
      const ratio = week.total / maxWeek;
      const barH =
        week.total === 0
          ? 4
          : Math.max(10, Math.round(Math.pow(ratio, 0.68) * maxBarH));
      const y = chartBottom - barH;

      let level = 0;
      if (week.total > 0) {
        if (ratio >= 0.55) level = 4;
        else if (ratio >= 0.28) level = 3;
        else if (ratio >= 0.14) level = 2;
        else level = 1;
      }
      const frontColor = t.skyRamp[level];
      const topOpacity = level === 0 ? "0.5" : "1";
      const sideOpacity = level === 0 ? "0.35" : "0.65";

      const bw = 10;
      const dx = 3.5;
      const dy = 2.5;

      // Isometric 3-face column: front face, top diamond, right extruded side
      return `<g>
      <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw}" height="${barH}" rx="1.5" fill="${frontColor}"/>
      <polygon points="${x.toFixed(1)},${y.toFixed(1)} ${(x + dx).toFixed(1)},${(y - dy).toFixed(1)} ${(x + bw + dx).toFixed(1)},${(y - dy).toFixed(1)} ${(x + bw).toFixed(1)},${y.toFixed(1)}" fill="${frontColor}" opacity="${topOpacity}"/>
      <polygon points="${(x + bw).toFixed(1)},${y.toFixed(1)} ${(x + bw + dx).toFixed(1)},${(y - dy).toFixed(1)} ${(x + bw + dx).toFixed(1)},${(chartBottom - dy).toFixed(1)} ${(x + bw).toFixed(1)},${chartBottom}" fill="${frontColor}" opacity="${sideOpacity}"/>
    </g>`;
    })
    .join("\n    ");

  // Month labels roughly every 4 weeks
  const monthLabels = [];
  let lastMonth = "";
  for (let i = 0; i < weeks.length; i += 4) {
    const startStr = weeks[i].start || weeks[i].days?.[0]?.date;
    const dt = new Date(startStr + "T00:00:00Z");
    const m = dt.toLocaleString("en-US", { month: "short", timeZone: "UTC" });
    if (m !== lastMonth) {
      lastMonth = m;
      const x = chartLeft + i * colW;
      monthLabels.push(
        `<text x="${x.toFixed(1)}" y="208" fill="${t.dim}" font-family="'SF Mono', ui-monospace, Menlo, Consolas, monospace" font-size="10">${m}</text>`
      );
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" fill="none" role="img" aria-label="52-Week Engineering Activity Skyline including private repositories">
  <rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="14" fill="${t.bg}" stroke="${t.border}"/>

  <!-- Header -->
  <text x="32" y="36" fill="${t.text}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, sans-serif" font-size="13.5" font-weight="700" letter-spacing="0.02em">52-WEEK ACTIVITY SKYLINE</text>
  <text x="32" y="52" fill="${t.dim}" font-family="'SF Mono', ui-monospace, Menlo, Consolas, monospace" font-size="10.5">Weekly Commit Velocity · Private + Public + Dev Branches</text>

  <!-- Right Legend & Summary -->
  <rect x="650" y="22" width="198" height="26" rx="8" fill="${t.surface}" stroke="${t.border}"/>
  <text x="749" y="39" text-anchor="middle" fill="${t.cyan}" font-family="'SF Mono', ui-monospace, Menlo, Consolas, monospace" font-size="10.5" font-weight="600">PEAK: ${maxWeek} commits / wk</text>

  <!-- Subtle Horizontal Guide Lines -->
  <line x1="32" y1="90" x2="848" y2="90" stroke="${t.border}" stroke-dasharray="3 4"/>
  <line x1="32" y1="139" x2="848" y2="139" stroke="${t.border}" stroke-dasharray="3 4"/>
  <line x1="32" y1="188" x2="848" y2="188" stroke="${t.borderAccent}"/>

  <!-- Isometric Skyline Bars -->
  <g>
    ${bars}
  </g>

  <!-- Month Axis -->
  <g>
    ${monthLabels.join("\n    ")}
  </g>
</svg>`;
}

function renderProjectsSVG(themeName) {
  const t = THEMES[themeName];
  const W = 880;
  const H = 328;

  const projects = [
    {
      badge: "INTERNAL ERP SAAS",
      badgeColor: t.cyan,
      title: "HPZ One",
      role: "Core Software Engineer",
      line1: "Internal enterprise ERP SaaS platform spanning multi-currency",
      line2: "finance, operations, PIM, forecasting & mobile companion apps.",
      stack: ["TypeScript", "PHP", "Go", "Python", "Flutter"],
      x: 32,
      y: 66,
    },
    {
      badge: "ENTERPRISE ERP",
      badgeColor: t.indigo,
      title: "Akart ERP & CMS",
      role: "Full-Stack Engineer",
      line1: "Custom enterprise resource planning platform, CMS portal,",
      line2: "and corporate web presence built for operational scale.",
      stack: ["TypeScript", "Next.js", "PHP", "Laravel"],
      x: 452,
      y: 66,
    },
    {
      badge: "MULTI-VENDOR COMMERCE",
      badgeColor: t.emerald,
      title: "Apik Market",
      role: "Full-Stack Engineer",
      line1: "End-to-end multi-vendor e-commerce ecosystem with buyer",
      line2: "storefront, dedicated seller dashboard, and commerce API.",
      stack: ["TypeScript", "React", "PHP", "REST API"],
      x: 32,
      y: 194,
    },
    {
      badge: "IT PM & STUDIO",
      badgeColor: t.cyan,
      title: "Zestha Vutura & Famie",
      role: "IT Project Manager & Engineer",
      line1: "Leading technical delivery at Zestha Vutura while shipping",
      line2: "consumer mobile & SaaS products like Famie (Flutter + API).",
      stack: ["IT PM", "Flutter", "TypeScript", "PHP"],
      x: 452,
      y: 194,
    },
  ];

  const cards = projects
    .map((p) => {
      let px = p.x + 16;
      const pills = p.stack
        .map((s) => {
          const pw = s.length * 6.5 + 16;
          const el = `<rect x="${px}" y="${p.y + 84}" width="${pw}" height="20" rx="5" fill="${t.bg}" stroke="${t.borderAccent}"/>
    <text x="${px + pw / 2}" y="${p.y + 97.5}" text-anchor="middle" fill="${t.muted}" font-family="'SF Mono', ui-monospace, Menlo, Consolas, monospace" font-size="9.5" font-weight="600">${esc(s)}</text>`;
          px += pw + 6;
          return el;
        })
        .join("\n    ");

      return `
  <rect x="${p.x}" y="${p.y}" width="396" height="114" rx="10" fill="${t.surface}" stroke="${t.border}"/>
  <text x="${p.x + 16}" y="${p.y + 23}" fill="${t.text}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, sans-serif" font-size="15" font-weight="700">${esc(p.title)}</text>
  <text x="${p.x + 380}" y="${p.y + 21}" text-anchor="end" fill="${p.badgeColor}" font-family="'SF Mono', ui-monospace, Menlo, Consolas, monospace" font-size="9.5" font-weight="700" letter-spacing="0.06em">${esc(p.badge)}</text>
  <text x="${p.x + 16}" y="${p.y + 40}" fill="${t.dim}" font-family="'SF Mono', ui-monospace, Menlo, Consolas, monospace" font-size="10">${esc(p.role)}</text>
  <text x="${p.x + 16}" y="${p.y + 58}" fill="${t.textSecondary}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, sans-serif" font-size="11.5">${esc(p.line1)}</text>
  <text x="${p.x + 16}" y="${p.y + 73}" fill="${t.textSecondary}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, sans-serif" font-size="11.5">${esc(p.line2)}</text>
  ${pills}`;
    })
    .join("");

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" fill="none" role="img" aria-label="Selected Production Systems built by Muhammad Dhuha Rohim">
  <rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="14" fill="${t.bg}" stroke="${t.border}"/>
  <text x="32" y="38" fill="${t.text}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, sans-serif" font-size="13.5" font-weight="700" letter-spacing="0.02em">SELECTED PRODUCTION SYSTEMS</text>
  <text x="32" y="53" fill="${t.dim}" font-family="'SF Mono', ui-monospace, Menlo, Consolas, monospace" font-size="10.5">Private Enterprise &amp; Commercial Work · NDA-Safe Architecture Overview</text>
  ${cards}
</svg>`;
}

async function main() {
  const fromCache = process.argv.includes("--from-cache");
  let stats;
  let renderStats;

  if (fromCache) {
    stats = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "stats.json"), "utf8"));
    renderStats = stats;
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
      calendar: {
        weeks: calendar.weeks.map((w) => ({
          start: w.days[0].date,
          total: w.total,
        })),
      },
    };
    renderStats = stats;

    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(DATA_DIR, "stats.json"),
      JSON.stringify(stats, null, 2) + "\n"
    );
  }

  fs.mkdirSync(ASSETS_DIR, { recursive: true });

  // Render dark + light SVG suites
  for (const mode of ["dark", "light"]) {
    fs.writeFileSync(
      path.join(ASSETS_DIR, `hero-${mode}.svg`),
      renderHeroSVG(renderStats, mode)
    );
    fs.writeFileSync(
      path.join(ASSETS_DIR, `telemetry-${mode}.svg`),
      renderTelemetrySVG(renderStats, mode)
    );
    fs.writeFileSync(
      path.join(ASSETS_DIR, `skyline-${mode}.svg`),
      renderSkylineSVG(renderStats, mode)
    );
    fs.writeFileSync(
      path.join(ASSETS_DIR, `projects-${mode}.svg`),
      renderProjectsSVG(mode)
    );
  }

  console.log(
    `Done! Commits (12m): ${stats.commits12m} (${stats.privateCommits12m} private), Active weeks: ${stats.activeWeeks}/52`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
