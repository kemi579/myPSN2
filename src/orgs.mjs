// myPSN2 extension store: organizations ("corporate servers") and their service nodes.
// Kept in a separate SQLite file so the upstream Freedom schema stays untouched.
import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HttpError } from "../vendor/freedom-network/server/http.mjs";

export const NODE_KINDS = new Set(["game", "voice", "social", "saves", "gateway", "custom"]);
export const NODE_STATUSES = new Set(["planned", "online", "maintenance", "offline"]);

const id = () => crypto.randomUUID().replaceAll("-", "").slice(0, 16);
const now = () => new Date().toISOString();

function text(value, max, label, { min = 1 } = {}) {
  if (typeof value !== "string" || value.trim().length < min || value.length > max ||
      /[\x00-\x1f\x7f]/.test(value)) {
    throw new HttpError(400, `Invalid ${label}.`);
  }
  return value.trim();
}

export function slugify(value) {
  return value.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
}

function endpointUrl(value) {
  const raw = text(value, 300, "endpoint");
  let url;
  try { url = new URL(raw); }
  catch { throw new HttpError(400, "Endpoint must be a valid URL."); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new HttpError(400, "Endpoint must be an http(s) URL without embedded credentials.");
  }
  return url.origin + url.pathname.replace(/\/+$/, "");
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS organizations (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  region TEXT NOT NULL DEFAULT '',
  ownerAccountId TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public','private')),
  createdAt TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS organization_members (
  orgId TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  accountId TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner','admin','member')),
  joinedAt TEXT NOT NULL,
  PRIMARY KEY (orgId, accountId)
) STRICT;
CREATE INDEX IF NOT EXISTS members_account ON organization_members(accountId);
CREATE TABLE IF NOT EXISTS service_nodes (
  id TEXT PRIMARY KEY,
  orgId TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('game','voice','social','saves','gateway','custom')),
  endpoint TEXT NOT NULL,
  region TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','online','maintenance','offline')),
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS nodes_org ON service_nodes(orgId);
`;

export function openOrgStore(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(dataDir, "mypsn2.sqlite"));
  db.exec("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;");
  db.exec(SCHEMA);

  const getOrg = db.prepare("SELECT * FROM organizations WHERE id=?");
  const getMember = db.prepare("SELECT role FROM organization_members WHERE orgId=? AND accountId=?");
  const orgNodes = db.prepare("SELECT * FROM service_nodes WHERE orgId=? ORDER BY createdAt");
  const orgMembers = db.prepare("SELECT accountId, role, joinedAt FROM organization_members WHERE orgId=? ORDER BY joinedAt");
  let coreDb = null;
  function attachCore(database) { coreDb = database; }
  function withUsers(members) {
    if (!coreDb) return members;
    const lookup = coreDb.prepare("SELECT onlineId, onlineStatus, platform FROM users WHERE accountId=?");
    return members.map(m => ({ ...m, ...(lookup.get(m.accountId) || {}) }));
  }

  function resolveOrg(idOrSlug) {
    return getOrg.get(idOrSlug) || db.prepare("SELECT * FROM organizations WHERE slug=?").get(idOrSlug);
  }

  function requireRole(idOrSlug, accountId, roles = ["owner", "admin"]) {
    const org = resolveOrg(idOrSlug);
    if (!org) throw new HttpError(404, "Organization not found.");
    const member = getMember.get(org.id, accountId);
    if (!member || !roles.includes(member.role)) throw new HttpError(403, "No permission for this organization.");
    return org.id;
  }

  function decorate(row) {
    const nodes = orgNodes.all(row.id);
    const members = orgMembers.all(row.id);
    return {
      ...row,
      memberCount: members.length,
      nodeCount: nodes.length,
      onlineNodes: nodes.filter(n => n.status === "online").length,
    };
  }

  function list({ ownerAccountId = null } = {}) {
    const rows = ownerAccountId
      ? db.prepare(`SELECT o.* FROM organizations o JOIN organization_members m ON m.orgId=o.id
          WHERE m.accountId=? ORDER BY o.createdAt DESC`).all(ownerAccountId)
      : db.prepare("SELECT * FROM organizations ORDER BY createdAt DESC").all();
    return rows.map(decorate);
  }

  function get(idOrSlug) {
    const row = resolveOrg(idOrSlug);
    if (!row) throw new HttpError(404, "Organization not found.");
    return { ...decorate(row), members: withUsers(orgMembers.all(row.id)), nodes: orgNodes.all(row.id) };
  }

  function create(body, ownerAccountId) {
    const name = text(body.name, 60, "organization name", { min: 2 });
    const description = body.description == null ? "" : text(body.description, 240, "description", { min: 0 });
    const region = body.region == null ? "" : text(body.region, 40, "region", { min: 0 });
    const visibility = body.visibility === "private" ? "private" : "public";
    const slug = body.slug ? slugify(text(body.slug, 40, "slug")) : slugify(name);
    if (slug.length < 2) throw new HttpError(400, "Organization slug is too short.");
    if (db.prepare("SELECT 1 FROM organizations WHERE slug=?").get(slug)) {
      throw new HttpError(409, "An organization with that slug already exists.");
    }
    const orgId = id();
    const ts = now();
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(`INSERT INTO organizations (id,slug,name,description,region,ownerAccountId,visibility,createdAt)
        VALUES (?,?,?,?,?,?,?,?)`).run(orgId, slug, name, description, region, ownerAccountId, visibility, ts);
      db.prepare("INSERT INTO organization_members (orgId,accountId,role,joinedAt) VALUES (?,?,?,?)")
        .run(orgId, ownerAccountId, "owner", ts);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    return get(orgId);
  }

  function join(idOrSlug, accountId) {
    const row = resolveOrg(idOrSlug);
    if (!row) throw new HttpError(404, "Organization not found.");
    if (row.visibility !== "public") throw new HttpError(403, "This organization is private.");
    db.prepare("INSERT OR IGNORE INTO organization_members (orgId,accountId,role,joinedAt) VALUES (?,?,?,?)")
      .run(row.id, accountId, "member", now());
    return get(row.id);
  }

  function leave(idOrSlug, accountId) {
    const row = resolveOrg(idOrSlug);
    if (!row) throw new HttpError(404, "Organization not found.");
    const member = getMember.get(row.id, accountId);
    if (!member) throw new HttpError(404, "Membership not found.");
    if (member.role === "owner") throw new HttpError(400, "The owner cannot leave their own organization.");
    db.prepare("DELETE FROM organization_members WHERE orgId=? AND accountId=?").run(row.id, accountId);
    return get(row.id);
  }

  function addMember(idOrSlug, accountId, targetAccountId, onlineId, role = "member") {
    const orgId = requireRole(idOrSlug, accountId);
    if (!["admin", "member"].includes(role)) throw new HttpError(400, "Invalid member role.");
    const users = coreDb || db;
    const target = targetAccountId
      ? users.prepare("SELECT accountId FROM users WHERE accountId=?").get(targetAccountId)
      : users.prepare("SELECT accountId FROM users WHERE onlineId=?").get(text(onlineId, 24, "online ID"));
    if (!target) throw new HttpError(404, "Player not found.");
    db.prepare(`INSERT INTO organization_members (orgId,accountId,role,joinedAt) VALUES (?,?,?,?)
      ON CONFLICT(orgId,accountId) DO UPDATE SET role=excluded.role`).run(orgId, target.accountId, role, now());
    return get(orgId);
  }

  function addNode(idOrSlug, accountId, body) {
    const orgId = requireRole(idOrSlug, accountId);
    const name = text(body.name, 60, "node name");
    const kind = text(body.kind || "custom", 20, "node kind");
    if (!NODE_KINDS.has(kind)) throw new HttpError(400, "Unknown node kind.");
    const endpoint = endpointUrl(body.endpoint);
    const region = body.region == null ? "" : text(body.region, 40, "region", { min: 0 });
    const status = body.status || "planned";
    if (!NODE_STATUSES.has(status)) throw new HttpError(400, "Unknown node status.");
    const nodeId = id();
    const ts = now();
    db.prepare(`INSERT INTO service_nodes (id,orgId,name,kind,endpoint,region,status,createdAt,updatedAt)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(nodeId, orgId, name, kind, endpoint, region, status, ts, ts);
    return db.prepare("SELECT * FROM service_nodes WHERE id=?").get(nodeId);
  }

  function updateNode(idOrSlug, nodeId, accountId, patch) {
    const orgId = requireRole(idOrSlug, accountId);
    const current = db.prepare("SELECT * FROM service_nodes WHERE id=? AND orgId=?").get(nodeId, orgId);
    if (!current) throw new HttpError(404, "Service node not found.");
    const name = patch.name == null ? current.name : text(patch.name, 60, "node name");
    const kind = patch.kind == null ? current.kind : text(patch.kind, 20, "node kind");
    if (!NODE_KINDS.has(kind)) throw new HttpError(400, "Unknown node kind.");
    const endpoint = patch.endpoint == null ? current.endpoint : endpointUrl(patch.endpoint);
    const region = patch.region == null ? current.region : text(patch.region, 40, "region", { min: 0 });
    const status = patch.status == null ? current.status : patch.status;
    if (!NODE_STATUSES.has(status)) throw new HttpError(400, "Unknown node status.");
    db.prepare(`UPDATE service_nodes SET name=?,kind=?,endpoint=?,region=?,status=?,updatedAt=? WHERE id=?`)
      .run(name, kind, endpoint, region, status, now(), nodeId);
    return db.prepare("SELECT * FROM service_nodes WHERE id=?").get(nodeId);
  }

  function deleteNode(idOrSlug, nodeId, accountId) {
    const orgId = requireRole(idOrSlug, accountId);
    const removed = db.prepare("DELETE FROM service_nodes WHERE id=? AND orgId=?").run(nodeId, orgId);
    if (!removed.changes) throw new HttpError(404, "Service node not found.");
    return { ok: true };
  }

  function discovery({ org = "", kind = "", status = "online" } = {}) {
    const clauses = [];
    const params = [];
    if (status && status !== "all") {
      if (!NODE_STATUSES.has(status)) throw new HttpError(400, "Unknown node status.");
      clauses.push("n.status=?"); params.push(status);
    }
    if (kind) {
      if (!NODE_KINDS.has(kind)) throw new HttpError(400, "Unknown node kind.");
      clauses.push("n.kind=?"); params.push(kind);
    }
    if (org) { clauses.push("o.slug=?"); params.push(org); }
    const where = clauses.length ? "WHERE " + clauses.join(" AND ") : "";
    return db.prepare(`SELECT n.id,n.name,n.kind,n.endpoint,n.region,n.status,n.updatedAt,
      o.id AS organizationId,o.slug AS organizationSlug,o.name AS organizationName
      FROM service_nodes n JOIN organizations o ON o.id=n.orgId ${where} ORDER BY n.updatedAt DESC`).all(...params);
  }

  function stats() {
    const organizations = db.prepare("SELECT COUNT(*) AS c FROM organizations").get().c;
    const serviceNodes = db.prepare("SELECT COUNT(*) AS c FROM service_nodes").get().c;
    const onlineNodes = db.prepare("SELECT COUNT(*) AS c FROM service_nodes WHERE status='online'").get().c;
    return { organizations, serviceNodes, onlineNodes };
  }

  return {
    db, attachCore, list, get, create, join, leave, addMember, addNode, updateNode, deleteNode, discovery, stats,
    close: () => db.close(),
  };
}
