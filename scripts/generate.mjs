#!/usr/bin/env node
/**
 * Private-inclusive GitHub telemetry & Swiss Editorial 3D animated SVG generator.
 * Queries owned + collaborator private/public repositories (including active
 * non-default branches like `dev`) and renders a single monolithic Swiss Editorial
 * poster SVG (dark + light) + data/stats.json without ever exposing private repo names.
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

// Swiss Editorial monochrome + vermilion palette for languages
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
    accentDark: "#B52014",
    accentTop: "#FF5647",
    track: "#DFDBD2",
    // Isometric bar shades (low -> high -> peak vermilion)
    iso: [
      { top: "#E4E0D7", left: "#D5D0C5", right: "#C5C0B4" },
      { top: "#B8B4A9", left: "#9A968B", right: "#7E7A70" },
      { top: "#6A6861", left: "#4E4D47", right: "#363531" },
      { top: "#2C2B28", left: "#1A1A18", right: "#0D0D0C" },
      { top: "#FF5647", left: "#E63222", right: "#B52014" },
    ],
    langRamp: ["#E63222", "#111110", "#4A4A45", "#78766E", "#A3A096", "#C8C4BA"],
    cubeTop: "#FF5647",
    cubeLeft: "#E63222",
    cubeRight: "#B52014",
    slabTop: "#FFFFFF",
    slabLeft: "#DDD8CE",
    slabRight: "#BEB9AE",
    wire: "#111110",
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
    accentDark: "#C22719",
    accentTop: "#FF6B5C",
    track: "#242420",
    iso: [
      { top: "#262622", left: "#1E1E1B", right: "#161614" },
      { top: "#484741", left: "#373631", right: "#292824" },
      { top: "#7D7A71", left: "#615F58", right: "#4B4943" },
      { top: "#DEDBD2", left: "#BDB9AF", right: "#98948B" },
      { top: "#FF6B5C", left: "#FF4130", right: "#C22719" },
    ],
    langRamp: ["#FF4130", "#F4F2EC", "#B5B2A8", "#7E7C74", "#55534D", "#3B3A35"],
    cubeTop: "#FF6B5C",
    cubeLeft: "#FF4130",
    cubeRight: "#C22719",
    slabTop: "#2A2A26",
    slabLeft: "#1D1D1A",
    slabRight: "#141412",
    wire: "#F4F2EC",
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

  const CONCURRENCY = 8;
  let idx = 0;
  async function worker() {
    while (idx < targets.length) {
      const { repo, branch } = targets[idx++];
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

/**
 * Helper to draw a true 3D isometric box centered horizontally at (cx, baseY)
 * with diamond half-width rx, half-depth ry, and vertical extrusion height h.
 */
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

function renderSwissPosterSVG(stats, themeName) {
  const t = THEMES[themeName];
  const W = 880;
  const H = 1044;

  const weeks = stats.calendar.weeks;
  const maxWeek = Math.max(1, ...weeks.map((w) => w.total));
  const privCommitPct = Math.round(
    (stats.privateCommits12m / Math.max(1, stats.commits12m)) * 100
  );

  // Build 3D Isometric 52-Week City (2 staggered depth rows of 26 weeks OR 1 sweeping 3D isometric ribbon!)
  // A 4-row × 13-col isometric architectural grid (52 weeks = 4 quarters × 13 weeks!) looks AMAZING in true 3D!
  // Wait: 4 quarters (Q1..Q4) × 13 weeks = 52 weeks laid out on a true 3D isometric stage!
  // Let's check geometry so it fits cleanly inside x: [40..840], y: [465..670]
  // Isometric basis:
  //   col c (0..12) goes right-down: dx = +36, dy = +7.5
  //   row r (0..3)  goes left-down:  dx = -44, dy = +20
  // Wait: let's make it super readable chronologically left-to-right (13 weeks per row, 4 quarters stacked in 3D depth!)
  // Let's calculate exact bounding box for r in [0..3], c in [0..12]:
  //   originX = 250, originY = 532
  //   cx = originX + c * 42 - r * 36
  //   baseY = originY + c * 4.5 + r * 24
  // Let's check corners:
  //   (r=0, c=0):  cx = 250, baseY = 532
  //   (r=0, c=12): cx = 754, baseY = 586
  //   (r=3, c=0):  cx = 142, baseY = 604
  //   (r=3, c=12): cx = 646, baseY = 658
  // Peak tower h=92 at (r=3, c=12): topY = 658 - 92 = 566 (well below section header at y=462!)
  // Peak tower h=92 at (r=0, c=0):  topY = 532 - 92 = 440 -> let's push originY = 548 so even a peak in row 0 stays >= 456!
  // Let's check (r=3, c=12) with originY = 544: baseY = 544 + 54 + 72 = 670, bottom point = 670 + 8 = 678 (section ends at y=696 — 18px crisp margin!).
  // Painter's algorithm order: r = 0..3, c = 0..12 draws back-to-front cleanly!

  const originX = 248;
  const originY = 542;
  const colDx = 42;
  const colDy = 4.2;
  const rowDx = -34;
  const rowDy = 24;
  const rx = 14.5;
  const ry = 7.2;

  // Isometric stage base shadow/grid lines
  const stageTop = `${(originX - 24).toFixed(1)},${(originY - 12).toFixed(1)}`;
  const stageRight = `${(originX + 12 * colDx + 26).toFixed(1)},${(originY + 12 * colDy - 4).toFixed(1)}`;
  const stageBottom = `${(originX + 12 * colDx + 3 * rowDx + 24).toFixed(1)},${(originY + 12 * colDy + 3 * rowDy + 18).toFixed(1)}`;
  const stageLeft = `${(originX + 3 * rowDx - 26).toFixed(1)},${(originY + 3 * rowDy + 10).toFixed(1)}`;

  const quarterLabels = ["Q1", "Q2", "Q3", "Q4"];
  const isoQuarterTags = quarterLabels
    .map((q, r) => {
      const qx = originX + r * rowDx - 50;
      const qy = originY + r * rowDy + 6;
      return `<text x="${qx.toFixed(1)}" y="${qy.toFixed(1)}" text-anchor="end" fill="${t.muted}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="9.5" font-weight="600">${q}</text>`;
    })
    .join("\n    ");

  const isoTowers = [];
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 13; c++) {
      const idx = r * 13 + c;
      const week = weeks[idx] || { total: 0 };
      const ratio = week.total / maxWeek;
      const h = week.total === 0 ? 4 : Math.max(9, Math.round(Math.pow(ratio, 0.65) * 86));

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
      isoTowers.push(
        isoBox(cx, baseY, rx, ry, h, t.iso[level], cls, `animation-delay:${delay}s;`)
      );
    }
  }

  // Segmented Swiss Language bar (bottom-left panel)
  const barX = 36;
  const barY = 758;
  const barW = 376;
  let segOffset = 0;
  const langSegments = stats.languages
    .map((lang, idx) => {
      const color = t.langRamp[idx] || t.muted;
      const w =
        idx === stats.languages.length - 1
          ? Math.max(0, barW - segOffset)
          : Math.max(3, Math.round((lang.percent / 100) * barW));
      const rect = `<rect x="${barX + segOffset}" y="${barY}" width="${Math.max(
        0,
        w - 2
      )}" height="10" fill="${color}"/>`;
      segOffset += w;
      return rect;
    })
    .join("\n    ");

  const langRows = stats.languages
    .map((lang, i) => {
      const y = 796 + i * 25;
      const color = t.langRamp[i] || t.muted;
      const trackW = 146;
      const fillW = Math.max(3, Math.round((lang.percent / 100) * trackW));
      return `
    <rect x="36" y="${y - 8}" width="7" height="7" fill="${color}"/>
    <text x="52" y="${y}" fill="${t.ink}" font-family="'Helvetica Neue', Helvetica, Arial, sans-serif" font-size="12.5" font-weight="600">${esc(lang.name)}</text>
    <rect x="196" y="${y - 7}" width="${trackW}" height="5" fill="${t.track}"/>
    <rect class="bar-grow" x="196" y="${y - 7}" width="${fillW}" height="5" fill="${color}" style="animation-delay:${(0.15 + i * 0.08).toFixed(2)}s;"/>
    <text x="412" y="${y}" text-anchor="end" fill="${t.muted}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="11" font-weight="600">${lang.percent.toFixed(1)}%</text>`;
    })
    .join("");

  const projects = [
    {
      num: "01",
      tag: "INTERNAL ERP SAAS",
      title: "HPZ One",
      desc: "Multi-currency finance, ops, PIM, forecasting & mobile apps",
      stack: "TS · PHP · Go · Python · Flutter",
    },
    {
      num: "02",
      tag: "ENTERPRISE ERP",
      title: "Akart ERP & CMS",
      desc: "End-to-end ERP platform, CMS portal & corporate web",
      stack: "TypeScript · Next.js · PHP · Laravel",
    },
    {
      num: "03",
      tag: "MULTI-VENDOR",
      title: "Apik Market",
      desc: "Buyer storefront, seller dashboard & commerce REST API",
      stack: "TypeScript · React · PHP · REST API",
    },
    {
      num: "04",
      tag: "IT PM & STUDIO",
      title: "Zestha Vutura & Famie",
      desc: "Technical delivery leadership & Flutter/API consumer apps",
      stack: "IT PM · Flutter · TypeScript · PHP",
    },
  ];

  const projectRows = projects
    .map((p, i) => {
      const y = 754 + i * 68;
      const divider =
        i < projects.length - 1
          ? `<line x1="468" y1="${y + 56}" x2="844" y2="${y + 56}" stroke="${t.rule}"/>`
          : "";
      return `
  <text x="468" y="${y + 14}" fill="${t.accent}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="10.5" font-weight="700">${p.num}</text>
  <text x="494" y="${y + 14}" fill="${t.ink}" font-family="'Helvetica Neue', Helvetica, Arial, sans-serif" font-size="14" font-weight="700" letter-spacing="-0.01em">${esc(p.title)}</text>
  <text x="844" y="${y + 13}" text-anchor="end" fill="${t.muted}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="9" font-weight="600" letter-spacing="0.08em">${esc(p.tag)}</text>
  <text x="494" y="${y + 31}" fill="${t.inkSoft}" font-family="'Helvetica Neue', Helvetica, Arial, sans-serif" font-size="11.5">${esc(p.desc)}</text>
  <text x="494" y="${y + 46}" fill="${t.muted}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="9.5">${esc(p.stack)}</text>
  ${divider}`;
    })
    .join("");

  // Private repo ratio bar in bottom-left footer
  const privBarW = Math.round((stats.privateRatio / 100) * 376);

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" fill="none" role="img" aria-label="Muhammad Dhuha Rohim - Swiss Editorial Engineering Telemetry and Portfolio Sheet">
  <style>
    @keyframes floatCube {
      0%, 100% { transform: translateY(0px); }
      50% { transform: translateY(-7px); }
    }
    @keyframes floatMid {
      0%, 100% { transform: translateY(0px); }
      50% { transform: translateY(-3.5px); }
    }
    @keyframes pulseDot {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.35; transform: scale(0.75); }
    }
    @keyframes isoBreathe {
      0%, 100% { transform: translateY(0px); }
      50% { transform: translateY(-2.5px); }
    }
    @keyframes isoPeak {
      0%, 100% { transform: translateY(0px); }
      50% { transform: translateY(-5px); }
    }
    @keyframes dashOrbit {
      from { stroke-dashoffset: 0; }
      to { stroke-dashoffset: -48; }
    }
    @keyframes barPulse {
      0%, 100% { opacity: 1; }
      50% { opacity: 0.72; }
    }
    .cube-float { animation: floatCube 4.2s ease-in-out infinite; }
    .slab-float { animation: floatMid 4.2s ease-in-out 0.35s infinite; }
    .live-dot { transform-box: fill-box; transform-origin: center; animation: pulseDot 2s ease-in-out infinite; }
    .iso-breathe { animation: isoBreathe 4.8s ease-in-out infinite; }
    .iso-peak { animation: isoPeak 3.2s ease-in-out infinite; }
    .orbit-ring { animation: dashOrbit 6s linear infinite; }
    .bar-grow { animation: barPulse 4s ease-in-out infinite; }
  </style>

  <!-- Outer Monolithic Swiss Sheet -->
  <rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" fill="${t.paper}" stroke="${t.ruleHeavy}" stroke-width="1"/>
  <!-- Top Swiss Vermilion Accent Rule -->
  <rect x="1" y="1" width="${W - 2}" height="5" fill="${t.accent}"/>

  <!-- =================================================================== -->
  <!-- TOP EDITORIAL MASTHEAD STRIP                                        -->
  <!-- =================================================================== -->
  <rect x="36" y="21" width="9" height="9" fill="${t.accent}"/>
  <text x="53" y="29.5" fill="${t.ink}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="10" font-weight="700" letter-spacing="0.1em">EDITION 2026 · PRIVATE TELEMETRY VERIFIED</text>
  <circle class="live-dot" cx="352" cy="25.5" r="3.5" fill="${t.accent}"/>
  <text x="844" y="29.5" text-anchor="end" fill="${t.muted}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="10" font-weight="600" letter-spacing="0.06em">INDONESIA (UTC+7) · SYNCED ${esc(stats.generatedDate)}</text>
  <line x1="1" y1="42" x2="${W - 1}" y2="42" stroke="${t.ruleHeavy}" stroke-width="1"/>

  <!-- =================================================================== -->
  <!-- HERO SECTION (ASYMMETRIC SWISS 8/4 SPLIT WITH 3D KINETIC SCULPTURE) -->
  <!-- =================================================================== -->
  <text x="36" y="102" fill="${t.ink}" font-family="'Helvetica Neue', Helvetica, Arial, sans-serif" font-size="48" font-weight="800" letter-spacing="-0.035em">MUHAMMAD</text>
  <text x="36" y="152" fill="${t.ink}" font-family="'Helvetica Neue', Helvetica, Arial, sans-serif" font-size="48" font-weight="800" letter-spacing="-0.035em">DHUHA ROHIM</text>

  <text x="36" y="186" fill="${t.accent}" font-family="'Helvetica Neue', Helvetica, Arial, sans-serif" font-size="15.5" font-weight="700" letter-spacing="0.01em">SOFTWARE ENGINEER  /  IT PROJECT MANAGER @ ZESTHA VUTURA</text>

  <text x="36" y="214" fill="${t.inkSoft}" font-family="'Helvetica Neue', Helvetica, Arial, sans-serif" font-size="13.5">Architecting internal ERP SaaS, multi-vendor commerce &amp; mobile systems.</text>
  <text x="36" y="236" fill="${t.muted}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="11">Private-first workflow — verified across owned &amp; collaborator repos.</text>

  <!-- Vertical Hero Divider -->
  <line x1="616" y1="42" x2="616" y2="264" stroke="${t.rule}"/>

  <!-- 3D Animated Swiss Kinetic Isometric Sculpture (Right Hero Cell) -->
  <g>
    <!-- Subtle architectural crosshair & animated dashed orbit -->
    <line x1="664" y1="146" x2="832" y2="146" stroke="${t.rule}" stroke-dasharray="2 3"/>
    <line x1="748" y1="64" x2="748" y2="226" stroke="${t.rule}" stroke-dasharray="2 3"/>
    <ellipse class="orbit-ring" cx="748" cy="156" rx="74" ry="34" stroke="${t.wire}" stroke-opacity="0.25" stroke-width="1" stroke-dasharray="4 4"/>

    <!-- Base Isometric Architectural Slab -->
    ${isoBox(748, 194, 52, 24, 10, { top: t.slabTop, left: t.slabLeft, right: t.slabRight })}

    <!-- Mid Floating Isometric Slab -->
    ${isoBox(748, 166, 38, 18, 12, { top: t.iso[2].top, left: t.iso[2].left, right: t.iso[2].right }, "slab-float")}

    <!-- Top Floating Vermilion 3D Hero Cube -->
    ${isoBox(748, 134, 24, 11.5, 24, { top: t.cubeTop, left: t.cubeLeft, right: t.cubeRight }, "cube-float")}

    <!-- Swiss Index Caption -->
    <text x="748" y="246" text-anchor="middle" fill="${t.muted}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="9.5" font-weight="600" letter-spacing="0.1em">FIG 01 · ${stats.privateRepos}/${stats.totalRepos} PRIVATE (${stats.privateRatio}%)</text>
  </g>

  <!-- Heavy Section Divider -->
  <line x1="1" y1="264" x2="${W - 1}" y2="264" stroke="${t.ruleHeavy}" stroke-width="1.5"/>

  <!-- =================================================================== -->
  <!-- 01 / VERIFIED TELEMETRY (4-COLUMN SWISS KPI GRID)                   -->
  <!-- =================================================================== -->
  <text x="36" y="288" fill="${t.muted}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="10" font-weight="700" letter-spacing="0.1em">01 / VERIFIED TELEMETRY — LAST 12 MONTHS (OWNED + COLLABORATOR · ALL ACTIVE BRANCHES)</text>
  <line x1="1" y1="300" x2="${W - 1}" y2="300" stroke="${t.rule}"/>

  <!-- KPI 1 -->
  <text x="36" y="324" fill="${t.muted}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="9.5" font-weight="600" letter-spacing="0.08em">TOTAL COMMITS</text>
  <text x="36" y="370" fill="${t.accent}" font-family="'Helvetica Neue', Helvetica, Arial, sans-serif" font-size="42" font-weight="800" letter-spacing="-0.03em">${fmtNum(stats.commits12m)}</text>
  <text x="36" y="394" fill="${t.inkSoft}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="10.5">incl. dev &amp; staging branches</text>
  <line x1="234" y1="300" x2="234" y2="412" stroke="${t.rule}"/>

  <!-- KPI 2 -->
  <text x="256" y="324" fill="${t.muted}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="9.5" font-weight="600" letter-spacing="0.08em">PRIVATE COMMITS</text>
  <text x="256" y="370" fill="${t.ink}" font-family="'Helvetica Neue', Helvetica, Arial, sans-serif" font-size="42" font-weight="800" letter-spacing="-0.03em">${fmtNum(stats.privateCommits12m)}</text>
  <text x="256" y="394" fill="${t.inkSoft}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="10.5">${privCommitPct}% of yearly output</text>
  <line x1="454" y1="300" x2="454" y2="412" stroke="${t.rule}"/>

  <!-- KPI 3 -->
  <text x="476" y="324" fill="${t.muted}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="9.5" font-weight="600" letter-spacing="0.08em">DELIVERY CADENCE</text>
  <text x="476" y="370" fill="${t.ink}" font-family="'Helvetica Neue', Helvetica, Arial, sans-serif" font-size="42" font-weight="800" letter-spacing="-0.03em">${stats.activeWeeks}<tspan fill="${t.muted}" font-size="24" font-weight="600">/52w</tspan></text>
  <text x="476" y="394" fill="${t.inkSoft}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="10.5">${stats.activeDays} active coding days</text>
  <line x1="674" y1="300" x2="674" y2="412" stroke="${t.rule}"/>

  <!-- KPI 4 -->
  <text x="696" y="324" fill="${t.muted}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="9.5" font-weight="600" letter-spacing="0.08em">REPOSITORIES</text>
  <text x="696" y="370" fill="${t.ink}" font-family="'Helvetica Neue', Helvetica, Arial, sans-serif" font-size="42" font-weight="800" letter-spacing="-0.03em">${fmtNum(stats.totalRepos)}</text>
  <text x="696" y="394" fill="${t.inkSoft}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="10.5">${stats.privateRepos} priv · ${stats.activeRepos12m} active</text>

  <!-- Heavy Section Divider -->
  <line x1="1" y1="412" x2="${W - 1}" y2="412" stroke="${t.ruleHeavy}" stroke-width="1.5"/>

  <!-- =================================================================== -->
  <!-- 02 / 3D ISOMETRIC VELOCITY SKYLINE (4 QUARTERS × 13 WEEKS = 52W)    -->
  <!-- =================================================================== -->
  <text x="36" y="436" fill="${t.muted}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="10" font-weight="700" letter-spacing="0.1em">02 / 3D ISOMETRIC ACTIVITY SKYLINE — 52 WEEKS (4 QUARTERS × 13 WEEKS)</text>
  <rect x="708" y="423" width="136" height="19" fill="${t.accent}"/>
  <text x="776" y="436" text-anchor="middle" fill="#FFFFFF" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="9.5" font-weight="700" letter-spacing="0.06em">PEAK ${maxWeek} / WK</text>
  <line x1="1" y1="448" x2="${W - 1}" y2="448" stroke="${t.rule}"/>

  <!-- Subtle 3D Stage Platform -->
  <polygon points="${stageTop} ${stageRight} ${stageBottom} ${stageLeft}" fill="${t.paperAlt}" stroke="${t.rule}" stroke-width="1"/>
  <g>
    ${isoQuarterTags}
  </g>
  <g>
    ${isoTowers.join("\n    ")}
  </g>

  <!-- Legend bottom-right of skyline -->
  <text x="36" y="684" fill="${t.muted}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="9.5">Q1 (OLDEST) → Q4 (LATEST) · HEIGHT = WEEKLY COMMIT VOLUME</text>
  <rect x="742" y="676" width="10" height="8" fill="${t.iso[0].left}"/>
  <rect x="756" y="676" width="10" height="8" fill="${t.iso[1].left}"/>
  <rect x="770" y="676" width="10" height="8" fill="${t.iso[2].left}"/>
  <rect x="784" y="676" width="10" height="8" fill="${t.iso[3].left}"/>
  <rect x="798" y="676" width="10" height="8" fill="${t.iso[4].left}"/>
  <text x="844" y="684" text-anchor="end" fill="${t.muted}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="9.5">PEAK</text>

  <!-- Heavy Section Divider -->
  <line x1="1" y1="698" x2="${W - 1}" y2="698" stroke="${t.ruleHeavy}" stroke-width="1.5"/>

  <!-- =================================================================== -->
  <!-- BOTTOM 2-COLUMN SWISS GRID: 03 / LANGUAGE DNA  |  04 / SYSTEMS      -->
  <!-- =================================================================== -->
  <text x="36" y="722" fill="${t.muted}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="10" font-weight="700" letter-spacing="0.1em">03 / LANGUAGE DNA (${stats.totalRepos} REPOS)</text>
  <text x="468" y="722" fill="${t.muted}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="10" font-weight="700" letter-spacing="0.1em">04 / SELECTED PRODUCTION SYSTEMS (NDA-SAFE)</text>
  <line x1="1" y1="734" x2="${W - 1}" y2="734" stroke="${t.rule}"/>
  <line x1="440" y1="698" x2="440" y2="${H - 1}" stroke="${t.ruleHeavy}" stroke-width="1"/>

  <!-- Left Column: Language DNA -->
  <g>
    ${langSegments}
  </g>
  <g>${langRows}
  </g>

  <!-- Private Footprint Sub-block -->
  <line x1="36" y1="946" x2="412" y2="946" stroke="${t.rule}"/>
  <text x="36" y="968" fill="${t.muted}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="9.5" font-weight="700" letter-spacing="0.08em">PRIVATE VS. PUBLIC REPOSITORY RATIO</text>
  <text x="412" y="968" text-anchor="end" fill="${t.accent}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="10" font-weight="700">${stats.privateRatio}% PRIVATE</text>
  <rect x="36" y="978" width="376" height="8" fill="${t.track}"/>
  <rect class="bar-grow" x="36" y="978" width="${privBarW}" height="8" fill="${t.accent}"/>
  <text x="36" y="1008" fill="${t.muted}" font-family="'SF Mono', ui-monospace, Menlo, monospace" font-size="9.5">ZERO CONFIDENTIAL REPO NAMES EXPOSED · AUTO-SYNCED DAILY</text>

  <!-- Right Column: Selected Production Systems -->
  <g>${projectRows}
  </g>
</svg>`;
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
      calendar: {
        weeks: calendar.weeks,
      },
    };

    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(DATA_DIR, "stats.json"),
      JSON.stringify(stats, null, 2) + "\n"
    );
  }

  fs.mkdirSync(ASSETS_DIR, { recursive: true });
  for (const mode of ["dark", "light"]) {
    fs.writeFileSync(
      path.join(ASSETS_DIR, `profile-${mode}.svg`),
      renderSwissPosterSVG(stats, mode)
    );
  }

  console.log(
    `Rendered Swiss Editorial 3D poster SVGs! Commits (12m): ${stats.commits12m} (${stats.privateCommits12m} private), Active weeks: ${stats.activeWeeks}/52`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
