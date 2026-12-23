#!/usr/bin/env node
// source-urls-lib.mjs — the pure half of check-source-urls.mjs.
//
// Split out for the same reason i18n-lib.mjs exists: the checker runs its whole
// pass at import time under top-level await, so nothing in it can be imported
// from a test. Collection and normalisation are where the bugs would be silent
// — a field this stops recognising is a source that stops being checked — so
// they live here and are covered by tests/unit/source-urls.test.mjs.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';

// Deliberately not data/offices.yaml. It holds `booking:` and `mapUrl:`, which
// are navigation, not citations — a booking portal bouncing you to its login
// screen is the portal working, not a source rotting.
export const SOURCE_FILES = ['data/countries.yaml', 'data/fees.yaml', 'data/forms.yaml'];
export const STAGES_DIR = 'data/stages';

export function stageFiles() {
  try {
    return readdirSync(STAGES_DIR)
      .filter((f) => f.endsWith('.yaml'))
      .map((f) => join(STAGES_DIR, f))
      .filter((f) => statSync(f).isFile());
  } catch {
    return [];
  }
}

// Every shape a source URL takes in this repo: `url` on a sources[] entry,
// `url` inside an inline `source:` block, and `sourceUrl` in fees.yaml.
export function collect(node, file, ownerId, out) {
  if (Array.isArray(node)) {
    for (const child of node) collect(child, file, ownerId, out);
    return;
  }
  if (!node || typeof node !== 'object') return;

  // countries.yaml keys its entries on `code`, everything else on `id`.
  const own = typeof node.id === 'string' ? node.id
    : typeof node.code === 'string' ? node.code
    : null;
  const id = own ?? ownerId;

  for (const key of ['url', 'sourceUrl']) {
    const value = node[key];
    if (typeof value === 'string' && /^https?:\/\//.test(value)) {
      out.push({ file, id, url: value, redirectOk: node.redirectOk === true });
    }
  }

  for (const value of Object.values(node)) collect(value, file, id, out);
}

export function gatherSources(onParseError = () => {}) {
  const out = [];
  for (const file of [...SOURCE_FILES, ...stageFiles()]) {
    let doc;
    try {
      doc = parseYaml(readFileSync(file, 'utf8'));
    } catch (err) {
      onParseError(file, err);
      continue;
    }
    collect(doc, file, null, out);
  }
  return out;
}

// Trailing slashes are the one difference nobody means. Everything else — a
// changed host, a changed path, a query string appended by a login redirect —
// is a real difference and the point of the check.
export const normalize = (u) => u.replace(/\/+$/, '');

// One fetch result → one verdict: null (fine), SKIP (not judged) or MOVED.
//
// Only a 2xx/3xx final answer can say where a page lives. On 2026-12-20 the
// runner fetched https://www.bafin.de/EN/home_node_en.html and was bounced to
// /error_path/400.html?al_req_id=… — the site's WAF refusing a datacenter IP.
// That was reported as MOVED, although the same URL answered 200 from a
// desktop. A refusal is the link check's job (lychee + the re-check judge it),
// so it is reported as SKIP with the status, never as a move. The status is
// also printed when the refusal comes from the cited URL itself, which used to
// pass silently.
//
// A deleted page that redirects to a landing page still answers 200, so the
// gov.pl case this checker exists for is still MOVED.
const isErrorPage = (u) => {
  try { return /^\/error_path\//.test(new URL(u).pathname); } catch { return false; }
};

export function classify(url, { status, finalUrl, error }, redirectOk = false) {
  if (status === 0) {
    return { level: 'SKIP', reason: error || 'unreachable' };
  }
  if (status >= 400) {
    const from = finalUrl && normalize(finalUrl) !== normalize(url) ? ` from ${finalUrl}` : '';
    return { level: 'SKIP', reason: `HTTP ${status}${from}` };
  }
  // Same refusal, served with a 200. German federal sites run on the
  // Government Site Builder CMS, which sends every error and maintenance
  // window to /error_path/… — on 2026-12-23 deutsche-rentenversicherung.de
  // redirected every page to /error_path/maintenance.html (planned downtime
  // to 28 Dec) and this reported the DRV source as MOVED. A page sent to the
  // site's own error path did not move; it is temporarily unavailable.
  if (finalUrl && isErrorPage(finalUrl)) {
    return { level: 'SKIP', reason: `HTTP ${status} error page ${finalUrl}` };
  }
  if (redirectOk) return null;
  if (finalUrl && normalize(finalUrl) !== normalize(url)) {
    return { level: 'MOVED', finalUrl, status };
  }
  return null;
}
