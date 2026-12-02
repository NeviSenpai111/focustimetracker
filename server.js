//focustime: tiny self-hosted focus tracker. No dependencies, run with `node server.js`.
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const qrcode = require("qrcode-generator");

const MONTH = 30 * 864e5;
const MAX_PLAN = 12 * 3600e3;
const INDEX = fs.readFileSync(path.join(__dirname, "public", "index.html"));

const db = new DatabaseSync(
  process.env.FOCUS_DB || path.join(__dirname, "focus.db"),
);
db.exec(`
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    salt BLOB NOT NULL, hash BLOB NOT NULL, created INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created INTEGER NOT NULL);
  -- one table for manual sessions (end_ms NULL while running) and plans (future start_ms)
  CREATE TABLE IF NOT EXISTS focus (
    id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    start_ms INTEGER NOT NULL, end_ms INTEGER);
  CREATE INDEX IF NOT EXISTS focus_user ON focus(user_id, start_ms);
`);
db.prepare("DELETE FROM sessions WHERE created < ?").run(Date.now() - MONTH);

const ACTIVE = "start_ms <= :now AND (end_ms IS NULL OR end_ms > :now)";
const q = {
  userByName: db.prepare("SELECT * FROM users WHERE name = ?"),
  addUser: db.prepare(
    "INSERT INTO users (name, salt, hash, created) VALUES (?, ?, ?, ?)",
  ),
  addSession: db.prepare(
    "INSERT INTO sessions (token, user_id, created) VALUES (?, ?, ?)",
  ),
  delSession: db.prepare("DELETE FROM sessions WHERE token = ?"),
  sessionUser:
    db.prepare(`SELECT u.id, u.name FROM sessions s JOIN users u ON u.id = s.user_id
                           WHERE s.token = ? AND s.created > ?`),
  board: db.prepare(`
    SELECT u.name, COUNT(f.id) > 0 AS focusing, MIN(f.start_ms) AS since,
           CASE WHEN COUNT(f.id) > 0 AND COUNT(f.id) = COUNT(f.end_ms) THEN MAX(f.end_ms) END AS until
    FROM users u LEFT JOIN focus f ON f.user_id = u.id AND ${ACTIVE}
    GROUP BY u.id ORDER BY u.name COLLATE NOCASE`),
  // manual sessions always start at "now", so a future start_ms is always a plan
  planned: db.prepare(`SELECT u.name, f.start_ms, f.end_ms FROM focus f JOIN users u ON u.id = f.user_id
                       WHERE f.start_ms > ? ORDER BY f.start_ms LIMIT 30`),
  myRows: db.prepare(
    "SELECT id, start_ms, end_ms FROM focus WHERE user_id = ? ORDER BY start_ms",
  ),
  isActive: db.prepare(
    `SELECT 1 FROM focus WHERE user_id = :uid AND ${ACTIVE}`,
  ),
  addFocus: db.prepare(
    "INSERT INTO focus (user_id, start_ms, end_ms) VALUES (?, ?, ?)",
  ),
  stop: db.prepare(
    `UPDATE focus SET end_ms = :now WHERE user_id = :uid AND ${ACTIVE}`,
  ),
  delPlan: db.prepare(
    "DELETE FROM focus WHERE id = ? AND user_id = ? AND start_ms > ?",
  ),
};

const fails = new Map(); // lowercased name -> { count, until }; resets on restart

function join({ name, passcode }) {
  name = String(name ?? "").trim();
  passcode = String(passcode ?? "");
  if (!/^[A-Za-z0-9_-]{2,24}$/.test(name))
    return [400, { error: "Username: 2–24 letters, digits, _ or -" }];
  if (passcode.length < 4 || passcode.length > 128)
    return [400, { error: "Passcode: at least 4 characters" }];
  const key = name.toLowerCase(),
    f = fails.get(key);
  if (f?.until > Date.now())
    return [429, { error: "Too many wrong tries. Wait a minute." }];

  let user = q.userByName.get(name);
  if (!user) {
    const salt = crypto.randomBytes(16);
    const { lastInsertRowid } = q.addUser.run(
      name,
      salt,
      crypto.scryptSync(passcode, salt, 32),
      Date.now(),
    );
    user = { id: lastInsertRowid, name };
  } else if (
    !crypto.timingSafeEqual(
      crypto.scryptSync(passcode, user.salt, 32),
      user.hash,
    )
  ) {
    const count = (f?.count ?? 0) + 1;
    fails.set(
      key,
      count >= 5 ? { count: 0, until: Date.now() + 60e3 } : { count, until: 0 },
    );
    return [401, { error: "Wrong passcode" }];
  }
  fails.delete(key);
  const token = crypto.randomBytes(32).toString("base64url");
  q.addSession.run(token, user.id, Date.now());
  return [200, { name: user.name }, token];
}

// shortcut: takes the first non-virtual network, wrong if the machine sits on several LANs at once.
function lanUrl() {
  const ip =
    Object.entries(os.networkInterfaces())
      .filter(([name]) => !/^(docker|br-|veth|virbr)/.test(name))
      .flatMap(([, addrs]) => addrs)
      .find((a) => a.family === "IPv4" && !a.internal)?.address ?? "127.0.0.1";
  return `http://${ip}:${server.address().port}/`;
}

function qr(text) {
  const code = qrcode(0, "M");
  code.addData(text);
  code.make();
  return code;
}

// Two QR rows per text line: '▀' painted with the top module as foreground, the bottom one as background.
function terminalQr(text) {
  const code = qr(text),
    n = code.getModuleCount(),
    quiet = 2;
  const dark = (r, c) =>
    r >= 0 && c >= 0 && r < n && c < n && code.isDark(r, c);
  const rgb = (d) => (d ? "0;0;0" : "255;255;255");
  let out = "";
  for (let r = -quiet; r < n + quiet; r += 2) {
    for (let c = -quiet; c < n + quiet; c++)
      out += `\x1b[38;2;${rgb(dark(r, c))};48;2;${rgb(dark(r + 1, c))}m▀`;
    out += "\x1b[0m\n";
  }
  return out;
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

async function readJson(req) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 10240) throw httpError(413, "Request too large");
  }
  try {
    return body ? JSON.parse(body) : {};
  } catch {
    throw httpError(400, "Bad JSON");
  }
}

function send(res, status, data, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(data));
}

async function api(req, res, route) {
  if (route === "POST /api/join") {
    const [status, data, token] = join(await readJson(req));
    const cookie =
      token &&
      `sid=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${MONTH / 1000}`;
    return send(res, status, data, cookie ? { "set-cookie": cookie } : {});
  }
  // public on purpose: the wall dashboard shows names, focus status and the join QR without a login
  if (route === "GET /api/dashboard") {
    const now = Date.now();
    return send(res, 200, {
      users: q.board.all({ now }),
      planned: q.planned.all(now),
    });
  }
  if (route === "GET /api/share") {
    const url = lanUrl();
    return send(res, 200, {
      url,
      svg: qr(url).createSvgTag({ cellSize: 1, margin: 4, scalable: true }),
    });
  }

  const sid = /(?:^|;\s*)sid=([\w-]+)/.exec(req.headers.cookie || "")?.[1];
  const me = sid && q.sessionUser.get(sid, Date.now() - MONTH);
  if (!me) return send(res, 401, { error: "Please join first" });
  const now = Date.now(),
    uid = me.id;

  if (route === "POST /api/logout") {
    q.delSession.run(sid);
    return send(
      res,
      200,
      {},
      { "set-cookie": "sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0" },
    );
  }
  if (route === "GET /api/board")
    return send(res, 200, { me: me.name, users: q.board.all({ now }) });
  if (route === "GET /api/me")
    return send(res, 200, { name: me.name, rows: q.myRows.all(uid) });
  if (route === "POST /api/focus/start") {
    if (!q.isActive.get({ uid, now })) q.addFocus.run(uid, now, null);
    return send(res, 200, {});
  }
  if (route === "POST /api/focus/stop") {
    q.stop.run({ uid, now });
    return send(res, 200, {});
  }
  if (route === "POST /api/plans") {
    const { start, end } = await readJson(req);
    // 5 min grace so a block planned for "this minute" still counts
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < now - 5 * 60e3 ||
      end <= start ||
      end - start > MAX_PLAN
    ) {
      return send(res, 400, {
        error: "Plan must be in the future and at most 12 hours long",
      });
    }
    const { lastInsertRowid } = q.addFocus.run(uid, start, end);
    return send(res, 200, { id: Number(lastInsertRowid) });
  }
  const del = /^DELETE \/api\/plans\/(\d+)$/.exec(route);
  if (del) {
    const { changes } = q.delPlan.run(Number(del[1]), uid, now);
    return changes
      ? send(res, 200, {})
      : send(res, 404, { error: "No upcoming plan with that id" });
  }
  send(res, 404, { error: "Not found" });
}

const server = http.createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url, "http://local");
    if (pathname.startsWith("/api/"))
      return await api(req, res, `${req.method} ${pathname}`);
    if (pathname !== "/" || req.method !== "GET")
      return send(res, 404, { error: "Not found" });
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(INDEX);
  } catch (e) {
    if (!e.status) console.error(e);
    if (!res.headersSent)
      send(res, e.status || 500, {
        error: e.status ? e.message : "Server error",
      });
  }
});

if (require.main === module) {
  const port = Number(process.env.PORT) || 8080;
  server.listen(port, "0.0.0.0", () => {
    const url = lanUrl();
    console.log(
      `Focustime running at ${url}  (on this machine: http://localhost:${port}/)`,
    );
    console.log(`Dashboard, no login needed: ${url}#/dashboard`);
    console.log(`Scan to open it on your phone:\n\n${terminalQr(url)}`);
  });
}

module.exports = { server };
