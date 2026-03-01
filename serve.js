#!/usr/bin/env node
/**
 * ChatGPT Archive Server
 * Usage: node serve.js <archive-dir> [port]
 *
 * Requires viewer.html in the same directory.
 * No npm install needed — pure Node.js built-ins only.
 */

"use strict";
const http = require("http");
const fs   = require("fs");
const path = require("path");
const url  = require("url");

// ─── CLI ──────────────────────────────────────────────────────────────────────
const DIR  = process.argv[2];
const PORT = parseInt(process.argv[3] || process.env.PORT || "3000", 10);

if (!DIR) { console.error("Usage: node serve.js <archive-directory> [port]"); process.exit(1); }
if (!fs.existsSync(DIR)) { console.error("Directory not found:", path.resolve(DIR)); process.exit(1); }

const VIEWER_HTML = path.join(__dirname, "viewer.html");
if (!fs.existsSync(VIEWER_HTML)) {
  console.error("viewer.html not found alongside serve.js");
  process.exit(1);
}

// ─── Data loading ─────────────────────────────────────────────────────────────
function loadArchive(dir) {
  const files = fs.readdirSync(dir)
    .filter(f => /^conversations.*\.json$/i.test(f))
    .sort();
  if (!files.length) { console.error("No conversations*.json found in", dir); process.exit(1); }

  let all = [];
  for (const f of files) {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      if (Array.isArray(d)) { console.log("  Loaded", d.length, "from", f); all = all.concat(d); }
    } catch (e) { console.warn("  Failed:", f, e.message); }
  }
  const seen = new Set();
  return all
    .filter(c => { const id = c.id || c.conversation_id; if (seen.has(id)) return false; seen.add(id); return true; })
    .sort((a, b) => (b.update_time || 0) - (a.update_time || 0));
}

// Load optional projects.json if present
function loadProjects(dir) {
  const candidates = ["projects.json", "Projects.json"];
  for (const f of candidates) {
    const fp = path.join(dir, f);
    if (fs.existsSync(fp)) {
      try {
        const d = JSON.parse(fs.readFileSync(fp, "utf8"));
        // projects.json is typically an array of {id, title, ...}
        // or an object keyed by id
        const map = {};
        const arr = Array.isArray(d) ? d : Object.values(d);
        for (const p of arr) {
          if (p.id) map[p.id] = p.title || p.name || p.id;
        }
        console.log("  Loaded", Object.keys(map).length, "projects from", f);
        return map;
      } catch (e) { console.warn("  Failed to load projects:", e.message); }
    }
  }
  return {}; // will fall back to gizmo_id-derived names
}

// ─── Thread extraction ────────────────────────────────────────────────────────

// Known "boring" metadata keys we don't surface in debug view
const KNOWN_META_KEYS = new Set([
  "timestamp_", "message_type", "finish_details", "is_complete",
  "citations", "content_references", "default_model_slug", "model_slug",
  "parent_id", "request_id", "can_save", "dictation", "message_source",
  "triggered_by_system_hint_suggestion",
]);

// Known top-level conversation keys
const KNOWN_CONV_KEYS = new Set([
  "id", "title", "create_time", "update_time", "mapping", "current_node",
  "default_model_slug", "async_status", "conversation_id", "conversation_origin",
  "conversation_template_id", "context_scopes", "disabled_tool_ids", "gizmo_id",
  "gizmo_type", "is_archived", "is_do_not_remember", "is_read_only", "is_starred",
  "is_study_mode", "memory_scope", "moderation_results", "owner", "pinned_time",
  "plugin_ids", "safe_urls", "sugar_item_id", "sugar_item_visible", "voice",
  "atlas_mode_enabled", "blocked_urls",
]);

function getThread(conv, includeDebug) {
  const mapping = conv.mapping || {};
  const thread  = [];
  const visited = new Set();
  let nodeId = conv.current_node;

  while (nodeId && !visited.has(nodeId)) {
    visited.add(nodeId);
    const node = mapping[nodeId];
    if (!node) break;
    const msg = node.message;
    if (msg && msg.author) {
      const role    = msg.author.role;
      const content = msg.content || {};
      const ct      = content.content_type || "";
      const parts   = content.parts || [];
      const meta    = msg.metadata || {};
      const blocks  = [];

      if (role === "user" || role === "assistant") {
        for (const p of parts) {
          if (typeof p === "string" && p.trim()) {
            blocks.push({ type: "text", text: p.trim() });
          } else if (p && typeof p === "object") {
            if (p.content_type === "image_asset_pointer" && p.asset_pointer) {
              blocks.push({
                type: "image",
                fileId: p.asset_pointer.replace("sediment://", ""),
                width: p.width, height: p.height,
              });
            } else if (p.content_type === "audio_transcription" && p.text && p.direction === "in") {
              blocks.push({ type: "audio_transcript", text: p.text.trim() });
            }
          }
        }

        // Attachments from user message metadata
        if (role === "user" && meta.attachments && meta.attachments.length) {
          for (const att of meta.attachments) {
            if (att.id && /image/i.test(att.mime_type || "")) {
              blocks.push({ type: "image", fileId: att.id, width: att.width, height: att.height });
            }
          }
        }

        if (blocks.length) {
          const entry = { role, blocks, time: msg.create_time ? msg.create_time * 1000 : null };
          if (includeDebug) {
            // Collect interesting metadata for debug panel
            const debugMeta = {};
            for (const [k, v] of Object.entries(meta)) {
              if (!KNOWN_META_KEYS.has(k) && v !== null && v !== undefined && v !== "") {
                debugMeta[k] = v;
              }
            }
            if (Object.keys(debugMeta).length) entry.debugMeta = debugMeta;
          }
          thread.push(entry);
        }

      } else if (role === "tool" && meta.async_task_type === "image_gen") {
        // DALL-E generated image — attach to previous assistant message
        const imageBlocks = [];
        for (const p of parts) {
          if (p && typeof p === "object" && p.content_type === "image_asset_pointer" && p.asset_pointer) {
            imageBlocks.push({
              type: "dalle_image",
              fileId: p.asset_pointer.replace("sediment://", ""),
              width: p.width, height: p.height,
              title: meta.image_gen_title || meta.async_task_title || "",
              prompt: null, // filled below
            });
          }
        }
        if (imageBlocks.length) {
          // Find the prompt by walking up to the nearest assistant message with JSON content
          let promptText = null;
          let searchId = node.parent;
          for (let i = 0; i < 6 && searchId; i++) {
            const n = mapping[searchId];
            if (!n) break;
            const m = n.message;
            if (m && m.author && m.author.role === "assistant") {
              const ap = (m.content && m.content.parts) || [];
              for (const p of ap) {
                if (typeof p === "string") {
                  const match = p.match(/"prompt"\s*:\s*"([\s\S]{20,500})"/);
                  if (match) { promptText = match[1].replace(/\\n/g, "\n").replace(/\\"/g, '"'); break; }
                }
              }
              if (promptText) break;
            }
            searchId = n.parent;
          }
          for (const b of imageBlocks) b.prompt = promptText;

          // Attach to the last assistant message if it exists, otherwise add as standalone
          const lastAssistant = [...thread].reverse().find(m => m.role === "assistant");
          if (lastAssistant) {
            lastAssistant.blocks.push(...imageBlocks);
          } else {
            thread.push({ role: "assistant", blocks: imageBlocks, time: msg.create_time ? msg.create_time * 1000 : null });
          }
        }
      }
    }
    nodeId = node.parent;
  }
  return thread.reverse();
}

function parseAll(raw, projectNames) {
  return raw.map((conv, i) => {
    const msgs    = getThread(conv, false);
    const first   = msgs.find(m => m.role === "user");
    const preview = first ? ((first.blocks.find(b => b.type === "text") || {}).text || "").slice(0, 100) : "";
    const gizmoId = conv.gizmo_id || null;

    // Build list of non-empty unknown top-level keys for debug
    const unknownKeys = {};
    for (const [k, v] of Object.entries(conv)) {
      if (!KNOWN_CONV_KEYS.has(k) && v !== null && v !== undefined && v !== "" &&
          !(Array.isArray(v) && v.length === 0)) {
        unknownKeys[k] = v;
      }
    }

    return {
      idx:        i + 1,
      id:         conv.id || conv.conversation_id || String(i),
      title:      conv.title || "Untitled",
      created:    conv.create_time ? conv.create_time * 1000 : null,
      updated:    conv.update_time ? conv.update_time * 1000 : null,
      model:      conv.default_model_slug || "unknown",
      preview,
      msgs,
      gizmoId,
      projectName: gizmoId ? (projectNames[gizmoId] || null) : null,
      isStarred:  conv.is_starred || false,
      isArchived: conv.is_archived || false,
      _unknownKeys: unknownKeys,
      _raw: conv, // kept for debug route
    };
  });
}

// ─── Build project index ───────────────────────────────────────────────────────

// Stop-words to skip when inferring a project name from conversation titles
const STOP_WORDS = new Set([
  "a","an","the","and","or","but","in","on","at","to","for",
  "of","with","is","it","its","vs","by","via","how","why",
  "what","when","my","me","i","we","our","get","use","add","new",
  "more","from","up","fix","help","make","can","do","be","are",
  "has","had","not","no","as","this","that","into","over","about",
]);

function inferProjectName(titles) {
  const freq = {};
  const firstSeen = {}; // word -> position (titleIdx * 100 + wordIdx)
  for (let ti = 0; ti < titles.length; ti++) {
    const words = titles[ti].toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter(Boolean);
    const seenInTitle = new Set();
    for (let wi = 0; wi < words.length; wi++) {
      const w = words[wi];
      if (w.length < 3 || STOP_WORDS.has(w) || seenInTitle.has(w)) continue;
      seenInTitle.add(w);
      freq[w] = (freq[w] || 0) + 1;
      if (!(w in firstSeen)) firstSeen[w] = ti * 100 + wi;
    }
  }
  // For multi-title projects require ≥2 occurrences; for 1-2 title projects allow 1
  const minFreq = titles.length >= 3 ? 2 : 1;
  let candidates = Object.entries(freq)
    .filter(([, f]) => f >= minFreq)
    .sort((a, b) => b[1] - a[1] || firstSeen[a[0]] - firstSeen[b[0]])
    .slice(0, 4)
    .map(([w]) => w);
  // Re-order by first-seen position for natural reading
  candidates.sort((a, b) => firstSeen[a] - firstSeen[b]);
  // If we ended up with only 1 word, pad with the highest-freq freq=1 words to give more context
  if (candidates.length < 2) {
    const extras = Object.entries(freq)
      .filter(([w, f]) => f === 1 && !candidates.includes(w))
      .sort((a, b) => b[0].length - a[0].length || firstSeen[a[0]] - firstSeen[b[0]])
      .slice(0, 3 - candidates.length)
      .map(([w]) => w);
    extras.sort((a, b) => firstSeen[a] - firstSeen[b]);
    candidates = [...candidates, ...extras];
  }
  return candidates.slice(0, 3).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(" ") || null;
}

function buildProjectIndex(convs, projectNames) {
  const projects = {};
  for (const c of convs) {
    if (!c.gizmoId) continue;
    if (!projects[c.gizmoId]) {
      projects[c.gizmoId] = { id: c.gizmoId, name: projectNames[c.gizmoId] || null, convIds: [], titles: [] };
    }
    projects[c.gizmoId].convIds.push(c.id);
    projects[c.gizmoId].titles.push(c.title);
  }
  // Fill in inferred names for projects without an explicit name
  for (const p of Object.values(projects)) {
    if (!p.name) p.name = inferProjectName(p.titles);
    delete p.titles; // don't send to client
  }
  return Object.values(projects).sort((a, b) => b.convIds.length - a.convIds.length);
}

// Build fileId -> relative-path map by walking the archive tree recursively.
// ChatGPT exports put images both in the root AND in subdirs like dalle-generations/.
// index key  = file_HEXID  (the sediment:// pointer value)
// index value = relative path from DIR root  (may include a subdir)
function buildFileIndex(dir) {
  const index  = {};
  const hexKey = /^(file_[0-9a-f]+)/i;

  function walk(current) {
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); }
    catch (e) { return; }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        walk(path.join(current, entry.name));
      } else {
        const m = entry.name.match(hexKey);
        if (m) {
          const key     = m[1];
          const relPath = path.relative(dir, path.join(current, entry.name));
          if (!index[key]) index[key] = relPath; // root wins over subdir
        }
      }
    }
  }

  walk(dir);
  return index;
}

// ─── Boot ─────────────────────────────────────────────────────────────────────
console.log("\nChatGPT Archive Server");
console.log("Archive:", path.resolve(DIR), "\n");
const raw          = loadArchive(DIR);
const projectNames = loadProjects(DIR);
const convs        = parseAll(raw, projectNames);
const fileIndex    = buildFileIndex(DIR);
const projects     = buildProjectIndex(convs, projectNames);
// Back-fill inferred project names onto convs (buildProjectIndex may have derived them)
{ const nameMap = {};
  for (const p of projects) nameMap[p.id] = p.name;
  for (const c of convs) if (c.gizmoId && !c.projectName) c.projectName = nameMap[c.gizmoId] || null; }
console.log(
  "\nReady:", convs.length, "conversations,",
  projects.length, "projects,",
  Object.keys(fileIndex).length, "files indexed\n"
);

// ─── MIME types ───────────────────────────────────────────────────────────────
const MIME = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".webp": "image/webp", ".gif": "image/gif", ".svg": "image/svg+xml",
};

// ─── Request handler ──────────────────────────────────────────────────────────
function handler(req, res) {
  const parsed   = url.parse(req.url, true);
  const pathname = decodeURIComponent(parsed.pathname);
  const q        = parsed.query;

  // API: list/search conversations (optional project filter)
  if (pathname === "/api/conversations") {
    const search    = (q.q || "").toLowerCase();
    const projectId = q.project || null;
    let list = convs;
    if (projectId === "__none__") {
      list = list.filter(c => !c.gizmoId);
    } else if (projectId) {
      list = list.filter(c => c.gizmoId === projectId);
    }
    if (search) {
      list = list.filter(c =>
        c.title.toLowerCase().includes(search) ||
        c.preview.toLowerCase().includes(search) ||
        c.msgs.some(m => m.blocks.some(b => b.text && b.text.toLowerCase().includes(search)))
      );
    }
    return sendJSON(res, list.map(c => ({
      idx: c.idx, id: c.id, title: c.title, updated: c.updated,
      model: c.model, preview: c.preview, msgCount: c.msgs.length,
      gizmoId: c.gizmoId, projectName: c.projectName,
      isStarred: c.isStarred,
    })));
  }

  // API: single conversation (with optional debug metadata)
  if (pathname.startsWith("/api/conversation/")) {
    const id      = pathname.slice("/api/conversation/".length);
    const debug   = q.debug === "1";
    const convRaw = raw.find(c => (c.id || c.conversation_id) === id);
    const conv    = convs.find(c => c.id === id || String(c.idx) === id);
    if (!conv || !convRaw) return send404(res);

    const msgs = getThread(convRaw, debug);
    const out  = {
      id: conv.id, title: conv.title, created: conv.created, updated: conv.updated,
      model: conv.model, gizmoId: conv.gizmoId, projectName: conv.projectName,
      isStarred: conv.isStarred, msgs,
    };
    if (debug) {
      out.debugConvKeys = conv._unknownKeys;
    }
    return sendJSON(res, out);
  }

  // API: projects list
  if (pathname === "/api/projects") {
    return sendJSON(res, projects);
  }

  // API: stats
  if (pathname === "/api/stats") {
    const totalMsgs  = convs.reduce((s, c) => s + c.msgs.length, 0);
    const totalWords = convs.reduce((s, c) =>
      s + c.msgs.reduce((ms, m) =>
        ms + m.blocks.filter(b => b.text).reduce((ws, b) => ws + b.text.split(/\s+/).length, 0), 0), 0);
    const models = {};
    for (const c of convs) models[c.model] = (models[c.model] || 0) + 1;
    const dates = convs.filter(c => c.created).map(c => c.created);
    return sendJSON(res, {
      conversations: convs.length, messages: totalMsgs, words: totalWords,
      projects: projects.length,
      oldest: dates.length ? Math.min(...dates) : null,
      newest: dates.length ? Math.max(...dates) : null,
      models,
    });
  }

  // Search — returns per-message match snippets
  // ?q=<query>&project=<gizmo_id>  (project optional)
  if (pathname === "/api/search") {
    const rawQ     = (q.q || "").trim();
    const projectId = q.project || null;
    if (!rawQ) return sendJSON(res, { q: rawQ, results: [] });

    const terms = rawQ.toLowerCase().split(/\s+/).filter(Boolean);

    // Score a block of text: returns {score, snippet} or null
    function scoreText(text) {
      const lower = text.toLowerCase();
      const hits  = terms.filter(t => lower.includes(t));
      if (!hits.length) return null;
      // Find the first hit position to center the snippet
      const firstIdx = Math.min(...hits.map(t => lower.indexOf(t)));
      const start    = Math.max(0, firstIdx - 60);
      const end      = Math.min(text.length, firstIdx + 200);
      let snippet    = (start > 0 ? "…" : "") + text.slice(start, end).trim() + (end < text.length ? "…" : "");
      return { score: hits.length, snippet };
    }

    const results = [];
    let list = convs;
    if (projectId === "__none__") list = list.filter(c => !c.gizmoId);
    else if (projectId)          list = list.filter(c => c.gizmoId === projectId);

    for (const conv of list) {
      // Also match on title
      const titleLower = conv.title.toLowerCase();
      const titleMatch = terms.every(t => titleLower.includes(t));

      // Collect per-message matches
      const msgMatches = [];
      for (let mi = 0; mi < conv.msgs.length; mi++) {
        const msg = conv.msgs[mi];
        for (const block of msg.blocks) {
          if (!block.text) continue;
          const s = scoreText(block.text);
          if (s) {
            msgMatches.push({ msgIdx: mi, role: msg.role, score: s.score, snippet: s.snippet });
            break; // one match per message is enough
          }
        }
      }

      if (!titleMatch && !msgMatches.length) continue;

      // Compute project name
      const proj     = projects.find(pp => pp.id === conv.gizmoId);
      const projName = (proj && proj.name) || conv.projectName || null;

      results.push({
        id:          conv.id,
        title:       conv.title,
        updated:     conv.updated,
        model:       conv.model,
        gizmoId:     conv.gizmoId || null,
        projectName: projName,
        titleMatch,
        matches:     msgMatches.slice(0, 5), // cap per conv
        totalMatches: msgMatches.length,
      });
    }

    // Sort by total matches desc, then updated desc
    results.sort((a, b) => (b.totalMatches - a.totalMatches) || (b.updated - a.updated));

    return sendJSON(res, { q: rawQ, results: results.slice(0, 200) });
  }

  // File serving
  if (pathname.startsWith("/file/")) {
    const fileId   = pathname.slice("/file/".length);
    const relPath  = fileIndex[fileId];
    if (!relPath) return send404(res);
    const fullPath = path.join(DIR, relPath);
    if (!fs.existsSync(fullPath)) return send404(res);
    const ext  = path.extname(relPath).toLowerCase();
    const mime = MIME[ext] || "application/octet-stream";
    res.writeHead(200, { "Content-Type": mime, "Cache-Control": "public, max-age=86400" });
    fs.createReadStream(fullPath).pipe(res);
    return;
  }

  // Viewer HTML
  if (pathname === "/" || pathname === "/index.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(fs.readFileSync(VIEWER_HTML));
    return;
  }

  send404(res);
}

function sendJSON(res, data) {
  const body = JSON.stringify(data);
  res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}
function send404(res) { res.writeHead(404); res.end("Not found"); }

http.createServer(handler).listen(PORT, "127.0.0.1", () => {
  console.log("Open: http://localhost:" + PORT + "\n");
});
