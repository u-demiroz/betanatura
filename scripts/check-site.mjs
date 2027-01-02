#!/usr/bin/env node
// Static checks for betanatura.app (no dependencies; Node 18+).
// Run from the repo root: node scripts/check-site.mjs
//
// 1. Every local href/src/srcset target exists ("/privacy/" -> privacy/index.html).
// 2. Every in-page anchor (#id, /page/#id) points to an existing id.
// 3. Every data-config-href / data-config-text key exists in config.js.
// 4. Every page that mentions the product keeps the FDA disclaimer.
// 5. No phrases that imply FDA approval or disease claims (owner decision 21 Dec 2026).
// 6. sitemap.xml URLs and og/canonical betanatura.app URLs resolve to files.
// 7. Duplicate ids within a page.
// 8. Mangled text: entity names without "&", text glued after </li>.

import { readFileSync, existsSync, statSync, readdirSync } from "node:fs";
import { join, dirname, relative, posix } from "node:path";

const ROOT = process.cwd();
const SITE_ORIGIN = "https://betanatura.app";
const errors = [];
const err = (file, msg) => errors.push(`${file}: ${msg}`);

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name.startsWith(".") || name === "node_modules" || name === "scripts") continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (name.endsWith(".html")) out.push(p);
  }
  return out;
}

const pages = walk(ROOT).map((p) => relative(ROOT, p).split("\\").join("/"));
const html = Object.fromEntries(pages.map((p) => [p, readFileSync(join(ROOT, p), "utf8")]));

function idsOf(text) {
  return [...text.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
}

// Resolve a site path ("/privacy/", "../app.js", "assets/x.png") to a repo file, or null if missing.
function resolveLocal(fromPage, target) {
  const clean = target.split("#")[0].split("?")[0];
  if (clean === "") return fromPage;
  let p = clean.startsWith("/")
    ? clean.slice(1)
    : posix.normalize(posix.join(posix.dirname(fromPage), clean));
  if (p === "" || p === ".") p = "index.html";
  if (p.endsWith("/")) p += "index.html";
  if (existsSync(join(ROOT, p)) && statSync(join(ROOT, p)).isFile()) return p;
  if (existsSync(join(ROOT, p, "index.html"))) return posix.join(p, "index.html");
  return null;
}

// config.js keys
const configText = readFileSync(join(ROOT, "config.js"), "utf8");
const configKeys = new Set([...configText.matchAll(/^\s*([A-Z_]+)\s*:/gm)].map((m) => m[1]));

const FORBIDDEN = [
  /FDA[-\s]approved/i,
  /approved by (the )?FDA/i,
  /Registered FDA Facility/i,
  /FDA[-\s]registered/i,
  /\bcures?\b(?! or prevent)/i,
  /guaranteed weight loss/i,
];
const DISCLAIMER = /not been evaluated by the Food and Drug Administration/i;

for (const page of pages) {
  const text = html[page];
  const isRedirect = /http-equiv="refresh"/i.test(text);

  // 7. duplicate ids
  const ids = idsOf(text);
  const seen = new Set();
  for (const id of ids) {
    if (seen.has(id)) err(page, `duplicate id "${id}"`);
    seen.add(id);
  }

  // 8. mangled text from a bad search/replace: an entity name without its "&"
  //    (e.g. "ldquo;") or text glued right after a closing </li> on the same line.
  text.split("\n").forEach((line, i) => {
    const bare = line.match(/(?<![&\w#])(ldquo|rdquo|lsquo|rsquo|amp|nbsp|mdash|ndash|quot|hellip);/);
    if (bare) err(page, `line ${i + 1}: entity "${bare[0]}" is missing its "&"`);
    if (/<\/li>[^<\s]/.test(line)) err(page, `line ${i + 1}: text after </li> (broken list item)`);
  });

  // 1 + 2. links
  const refs = [];
  for (const m of text.matchAll(/\s(href|src)="([^"]*)"/g)) refs.push(m[2]);
  for (const m of text.matchAll(/\ssrcset="([^"]*)"/g))
    for (const part of m[1].split(",")) refs.push(part.trim().split(/\s+/)[0]);
  // Share-preview images and og:url live in content="..." with an absolute URL.
  for (const m of text.matchAll(/<meta (?:property|name)="(?:og:image|og:url|twitter:image)" content="([^"]*)"/g))
    refs.push(m[1]);
  for (const ref of refs) {
    if (!ref || /^(mailto:|tel:|javascript:|data:)/i.test(ref)) continue;
    let local = ref;
    if (/^https?:\/\//i.test(ref)) {
      if (!ref.startsWith(SITE_ORIGIN)) continue; // external: not checked here
      local = ref.slice(SITE_ORIGIN.length) || "/";
    }
    const target = resolveLocal(page, local);
    if (!target) {
      err(page, `broken link "${ref}"`);
      continue;
    }
    const hash = local.includes("#") ? local.split("#")[1] : "";
    if (hash && target.endsWith(".html") && !idsOf(html[target] ?? "").includes(hash))
      err(page, `missing anchor "${ref}" (no id="${hash}" in ${target})`);
  }

  // 3. config keys
  for (const m of text.matchAll(/data-config-(?:href|text)="([^"]+)"/g))
    if (!configKeys.has(m[1])) err(page, `config key "${m[1]}" not in config.js`);

  if (isRedirect) continue;
  const visible = text.replace(/<script[\s\S]*?<\/script>/gi, "").replace(/<style[\s\S]*?<\/style>/gi, "");

  // 4. disclaimer
  if (/capsule|supplement|GLP-1/i.test(visible) && !DISCLAIMER.test(visible))
    err(page, "mentions the product but has no FDA disclaimer");

  // 5. forbidden phrases (the disclaimer's own "diagnose, treat, cure, or prevent" is allowed)
  const withoutDisclaimer = visible.replace(/not intended to diagnose, treat, cure,? or prevent any disease/gi, "");
  for (const re of FORBIDDEN) {
    const m = withoutDisclaimer.match(re);
    if (m) err(page, `forbidden phrase "${m[0]}"`);
  }
}

// 6. sitemap
const sitemap = readFileSync(join(ROOT, "sitemap.xml"), "utf8");
for (const m of sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)) {
  const loc = m[1];
  if (!loc.startsWith(SITE_ORIGIN)) err("sitemap.xml", `foreign URL ${loc}`);
  else if (!resolveLocal("index.html", loc.slice(SITE_ORIGIN.length) || "/"))
    err("sitemap.xml", `URL has no page: ${loc}`);
}

// HTML files referenced by Pages must be reachable; also check robots.txt points at the sitemap.
if (!/Sitemap:\s*https:\/\/betanatura\.app\/sitemap\.xml/.test(readFileSync(join(ROOT, "robots.txt"), "utf8")))
  err("robots.txt", "missing Sitemap line");

if (errors.length) {
  console.error(`Site check failed (${errors.length}):\n- ` + errors.join("\n- "));
  process.exit(1);
}
console.log(`Site check passed: ${pages.length} pages, config keys ${[...configKeys].length}.`);
