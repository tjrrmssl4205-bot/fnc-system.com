/**
 * 동서울 물류센터 일일 출근 현황 대시보드 - 자체 서버 백엔드
 *
 * 대시보드 HTML(BACKEND_URL)이 호출하는 API:
 *   GET  /api?date=YYYY-MM-DD   -> 해당 날짜 데이터 반환 (없으면 최신 데이터)
 *   GET  /api                   -> 최신(가장 최근 날짜) 데이터 반환
 *   POST /api  (JSON body)      -> workDateStr 기준으로 저장(있으면 덮어씀, 없으면 새로 추가)
 *
 * 로그인 / 계정관리 API:
 *   POST   /api/login           -> { id, password } 검증 후 토큰 발급
 *   GET    /api/users           -> 계정 목록 (관리자 전용)
 *   POST   /api/users           -> 계정 생성 (관리자 전용)
 *   PUT    /api/users/:id       -> 계정 수정 (관리자 전용)
 *   DELETE /api/users/:id       -> 계정 삭제 (관리자 전용)
 *
 * TBM(작업 전 안전점검) API:
 *   GET    /api/tbm/:center?month=YYYY-MM       -> 해당 월 TBM 기록
 *   PUT    /api/tbm/:center/:date/:zone         -> 구역별 TBM 저장 (일반 계정은 오늘만)
 *   POST   /api/tbm-dev/:center/:zone           -> 파트장 휴대폰 등록키 발급 (관리자, 재발급 시 이전 키 무효)
 *   GET/POST/PUT/DELETE /api/tbm-zones/:center[/:k] -> TBM 파트(구역) 목록·추가·수정·삭제 (추가·수정·삭제는 관리자)
 *   GET/PUT /api/tbm-m/today  (X-TBM-Key 헤더) -> 휴대폰 전용: 오늘 내 구역 TBM 조회/저장
 *
 * 데이터는 Turso(외부 SQLite 호환 DB)에 저장됩니다. 서버를 재배포해도 데이터가 유지됩니다.
 * 환경변수 TURSO_DATABASE_URL, TURSO_AUTH_TOKEN 이 없으면 로컬 파일(data.sqlite)로 동작합니다. (개발/테스트용)
 */
const express = require("express");
const cors = require("cors");
const { createClient } = require("@libsql/client");
const path = require("path");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");

const app = express();
// async 라우트에서 오류가 나도 서버가 죽지 않고 500 응답을 주도록 감쌉니다.
["get", "post", "put", "delete"].forEach((m) => {
  const orig = app[m].bind(app);
  app[m] = (path, ...handlers) => {
    if (m === "get" && handlers.length === 0) return orig(path); // app.get(settingName)
    const last = handlers.pop();
    handlers.push((req, res, next) => Promise.resolve(last(req, res, next)).catch((e) => {
      console.error("API 오류:", e);
      if (!res.headersSent) res.status(500).json({ ok: false, error: "서버 오류가 발생했습니다." });
    }));
    return orig(path, ...handlers);
  };
});
const PORT = process.env.PORT || 3000;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, "data.sqlite");
// 운영시 Render의 Environment 탭에서 JWT_SECRET 환경변수를 별도로 설정해주세요.
const JWT_SECRET = process.env.JWT_SECRET || "fnc-logistics-dev-secret-change-me";

const TURSO_URL = process.env.TURSO_DATABASE_URL;
const db = createClient(
  TURSO_URL
    ? { url: TURSO_URL, authToken: process.env.TURSO_AUTH_TOKEN }
    : { url: "file:" + DB_PATH }
);
console.log(TURSO_URL ? "DB: Turso 사용 중 (재배포해도 데이터 유지)" : "DB: 로컬 파일 사용 중 (재배포 시 초기화됨 - TURSO 환경변수를 설정하세요)");

// 행(Row)을 일반 객체로 변환 (JSON 응답용)
function toObj(rs, row) {
  const o = {};
  rs.columns.forEach((c, i) => { o[c] = row[i]; });
  return o;
}
// better-sqlite3 스타일(get/all/run)을 비동기로 흉내내는 얇은 래퍼
function P(sql) {
  const norm = (args) => {
    if (args.length === 1 && args[0] && typeof args[0] === "object" && !Array.isArray(args[0])) return args[0];
    return args;
  };
  return {
    async get(...args) { const rs = await db.execute({ sql, args: norm(args) }); return rs.rows[0] ? toObj(rs, rs.rows[0]) : undefined; },
    async all(...args) { const rs = await db.execute({ sql, args: norm(args) }); return rs.rows.map((r) => toObj(rs, r)); },
    async run(...args) { await db.execute({ sql, args: norm(args) }); },
  };
}
async function initSchema() {

await db.execute(`
  CREATE TABLE IF NOT EXISTS state (
    workDateStr TEXT PRIMARY KEY,
    json TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  )
`);
await db.execute(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    passwordHash TEXT NOT NULL,
    name TEXT NOT NULL,
    centerName TEXT,
    role TEXT NOT NULL DEFAULT 'general',
    centerId TEXT,
    createdAt TEXT NOT NULL
  )
`);
// 예전 DB(centerId 컬럼 없이 만들어진 users 테이블)를 위한 안전한 컬럼 추가 (이미 있으면 무시)
try { await db.execute("ALTER TABLE users ADD COLUMN centerId TEXT"); } catch (e) { /* 이미 존재함 */ }
await db.execute(`
  CREATE TABLE IF NOT EXISTS posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category TEXT NOT NULL DEFAULT '공유',
    title TEXT NOT NULL,
    authorId TEXT,
    authorName TEXT,
    createdAt TEXT NOT NULL,
    attachmentName TEXT,
    attachmentType TEXT,
    attachmentData TEXT
  )
`);
await db.execute(`
  CREATE TABLE IF NOT EXISTS links (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    desc TEXT,
    url TEXT NOT NULL,
    sortOrder INTEGER,
    createdAt TEXT NOT NULL
  )
`);
// 예전 DB(sortOrder 컬럼 없이 만들어진 links 테이블)를 위한 안전한 컬럼 추가 (이미 있으면 무시)
try { await db.execute("ALTER TABLE links ADD COLUMN sortOrder INTEGER"); } catch (e) { /* 이미 존재함 */ }
try { await db.execute("ALTER TABLE links ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0"); } catch (e) { /* 이미 존재함 */ }
try { await db.execute("ALTER TABLE links ADD COLUMN defaultKey TEXT"); } catch (e) { /* 이미 존재함 */ }
// 계정별 개인 메모장 / 해야할일 (본인 계정만 읽고 씀)
await db.execute(`
  CREATE TABLE IF NOT EXISTS memos (
    userId TEXT PRIMARY KEY,
    content TEXT NOT NULL DEFAULT '',
    updatedAt TEXT NOT NULL
  )
`);
await db.execute(`
  CREATE TABLE IF NOT EXISTS todos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    userId TEXT NOT NULL,
    text TEXT NOT NULL,
    done INTEGER NOT NULL DEFAULT 0,
    createdAt TEXT NOT NULL
  )
`);
// 일일 마감보고 (센터 일일 마감보고 툴 - 기존 대시보드를 대체)
await db.execute(`
  CREATE TABLE IF NOT EXISTS daily_entries (
    center TEXT NOT NULL,
    date TEXT NOT NULL,
    json TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    PRIMARY KEY (center, date)
  )
`);
// 월별 휴무 계획표 (센터별, 월 단위로 JSON 저장)
await db.execute(`
  CREATE TABLE IF NOT EXISTS offday_months (
    center TEXT NOT NULL,
    month TEXT NOT NULL,
    json TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    PRIMARY KEY (center, month)
  )
`);
// TBM(작업 전 안전점검) 기록 (센터·날짜·구역별 1건)
await db.execute(`
  CREATE TABLE IF NOT EXISTS tbm_entries (
    center TEXT NOT NULL,
    date TEXT NOT NULL,
    zone TEXT NOT NULL,
    json TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    updatedBy TEXT,
    PRIMARY KEY (center, date, zone)
  )
`);
// TBM 휴대폰 등록키 (파트장 휴대폰 자동로그인용, 구역 단위 / TBM 입력만 가능)
await db.execute(`
  CREATE TABLE IF NOT EXISTS tbm_devices (
    code TEXT PRIMARY KEY,
    center TEXT NOT NULL,
    zone TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    createdBy TEXT,
    revoked INTEGER NOT NULL DEFAULT 0,
    lastUsedAt TEXT
  )
`);
// 등록 QR 1개당 사용하는 휴대폰 (최대 6대)
await db.execute(`
  CREATE TABLE IF NOT EXISTS tbm_device_phones (
    code TEXT NOT NULL,
    did TEXT NOT NULL,
    firstAt TEXT NOT NULL,
    lastAt TEXT,
    PRIMARY KEY (code, did)
  )
`);
// TBM 현장 사진 (구역·날짜당 최대 3장, JPEG data URL)
await db.execute(`
  CREATE TABLE IF NOT EXISTS tbm_photos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    center TEXT NOT NULL,
    date TEXT NOT NULL,
    zone TEXT NOT NULL,
    data TEXT NOT NULL,
    createdAt TEXT NOT NULL
  )
`);
// TBM 구역(파트) 목록 — 관리자가 추가·이름변경·삭제
await db.execute(`
  CREATE TABLE IF NOT EXISTS tbm_zones (
    center TEXT NOT NULL,
    k TEXT NOT NULL,
    name TEXT NOT NULL,
    eq TEXT,
    pp TEXT,
    ord INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (center, k)
  )
`);
await db.execute(`
  CREATE TABLE IF NOT EXISTS daily_config (
    id TEXT PRIMARY KEY,
    json TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  )
`);
}

// 재사용할 prepared statement들을 모듈 전역에 보관합니다.
// (요청마다 P()를 새로 호출하면, 일부 Node/better-sqlite3 조합에서
//  임시 Statement 객체가 곧바로 GC되면서 네이티브 크래시(Assertion failed)가
//  발생하는 경우가 있어 이를 방지하기 위함입니다.)
const stmt = {
  countUsers: P("SELECT COUNT(*) AS c FROM users"),
  insertUser: P(`
    INSERT INTO users (id, passwordHash, name, centerName, role, centerId, createdAt)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `),
  getUserById: P("SELECT * FROM users WHERE id = ?"),
  listUsers: P("SELECT id, name, centerName, centerId, role, createdAt FROM users ORDER BY createdAt ASC"),
  updateUser: P(`UPDATE users SET passwordHash=?, name=?, centerName=?, role=?, centerId=? WHERE id=?`),
  updateOwnCenter: P("UPDATE users SET centerId=? WHERE id=?"),
  deleteUser: P("DELETE FROM users WHERE id = ?"),
  countAdmins: P("SELECT COUNT(*) AS c FROM users WHERE role = 'admin'"),
  getStateByDate: P("SELECT * FROM state WHERE workDateStr = ?"),
  getLatestState: P("SELECT * FROM state ORDER BY workDateStr DESC LIMIT 1"),
  upsertState: P(`
    INSERT INTO state (workDateStr, json, updatedAt)
    VALUES (@workDateStr, @json, @updatedAt)
    ON CONFLICT(workDateStr) DO UPDATE SET json=excluded.json, updatedAt=excluded.updatedAt
  `),
  listState: P("SELECT workDateStr, updatedAt FROM state ORDER BY workDateStr DESC LIMIT 90"),

  countPosts: P("SELECT COUNT(*) AS c FROM posts"),
  insertPost: P(`
    INSERT INTO posts (category, title, authorId, authorName, createdAt, attachmentName, attachmentType, attachmentData)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `),
  listPosts: P("SELECT id, category, title, authorId, authorName, createdAt, attachmentName, attachmentType FROM posts ORDER BY id DESC LIMIT 200"),
  getPostById: P("SELECT * FROM posts WHERE id = ?"),
  deletePost: P("DELETE FROM posts WHERE id = ?"),

  countLinks: P("SELECT COUNT(*) AS c FROM links"),
  insertLink: P(`INSERT INTO links (name, desc, url, sortOrder, pinned, createdAt) VALUES (?, ?, ?, ?, ?, ?)`),
  listLinks: P("SELECT id, name, desc, url, sortOrder, pinned, createdAt FROM links ORDER BY sortOrder ASC, id ASC"),
  getLinkById: P("SELECT * FROM links WHERE id = ?"),
  getLinkByUrl: P("SELECT * FROM links WHERE url = ?"),
  setLinkPinned: P("UPDATE links SET pinned = 1 WHERE id = ?"),
  getLinkByKey: P("SELECT * FROM links WHERE defaultKey = ?"),
  listLegacyPinnedLinks: P("SELECT id FROM links WHERE pinned = 1 AND defaultKey IS NULL ORDER BY id ASC"),
  setLinkKey: P("UPDATE links SET defaultKey = ?, pinned = 1 WHERE id = ?"),
  updateLink: P("UPDATE links SET name = ?, desc = ?, url = ? WHERE id = ?"),
  deleteSampleLinks: P("DELETE FROM links WHERE url = 'https://example.com' AND pinned = 0"),
  deleteLink: P("DELETE FROM links WHERE id = ?"),

  getMemo: P("SELECT content, updatedAt FROM memos WHERE userId = ?"),
  upsertMemo: P(`
    INSERT INTO memos (userId, content, updatedAt) VALUES (@userId, @content, @updatedAt)
    ON CONFLICT(userId) DO UPDATE SET content=excluded.content, updatedAt=excluded.updatedAt
  `),
  listTodos: P("SELECT id, text, done, createdAt FROM todos WHERE userId = ? ORDER BY done ASC, id ASC LIMIT 300"),
  countTodos: P("SELECT COUNT(*) AS c FROM todos WHERE userId = ?"),
  insertTodo: P("INSERT INTO todos (userId, text, done, createdAt) VALUES (?, ?, 0, ?)"),
  getTodo: P("SELECT * FROM todos WHERE id = ?"),
  setTodoDone: P("UPDATE todos SET done = ? WHERE id = ?"),
  deleteTodo: P("DELETE FROM todos WHERE id = ?"),
  maxLinkOrder: P("SELECT COALESCE(MAX(sortOrder), 0) AS m FROM links"),
  updateLinkOrder: P("UPDATE links SET sortOrder = ? WHERE id = ?"),
  nullOrderLinks: P("SELECT id FROM links WHERE sortOrder IS NULL ORDER BY id ASC"),

  listOffdayMonths: P("SELECT month, json FROM offday_months WHERE center = ? ORDER BY month ASC"),
  upsertOffday: P(`
    INSERT INTO offday_months (center, month, json, updatedAt)
    VALUES (@center, @month, @json, @updatedAt)
    ON CONFLICT(center, month) DO UPDATE SET json=excluded.json, updatedAt=excluded.updatedAt
  `),
  deleteOffday: P("DELETE FROM offday_months WHERE center = ? AND month = ?"),

  listDailyEntries: P("SELECT center, date, json, updatedAt FROM daily_entries ORDER BY date ASC"),
  upsertDailyEntry: P(`
    INSERT INTO daily_entries (center, date, json, updatedAt)
    VALUES (@center, @date, @json, @updatedAt)
    ON CONFLICT(center, date) DO UPDATE SET json=excluded.json, updatedAt=excluded.updatedAt
  `),
  deleteDailyEntry: P("DELETE FROM daily_entries WHERE center = ? AND date = ?"),

  getDailyConfig: P("SELECT json FROM daily_config WHERE id = 'default'"),
  upsertDailyConfig: P(`
    INSERT INTO daily_config (id, json, updatedAt)
    VALUES ('default', @json, @updatedAt)
    ON CONFLICT(id) DO UPDATE SET json=excluded.json, updatedAt=excluded.updatedAt
  `),
};

// 최초 실행 시 기본 관리자 계정 자동 생성 (센터 ID: admin / 비밀번호: admin1234)
// 로그인 후 반드시 센터 계정관리에서 비밀번호를 변경하거나 새 관리자 계정을 만들고 이 계정은 삭제하세요.
async function seedAdmin() {
  const count = (await stmt.countUsers.get()).c;
  if (count === 0) {
    const hash = bcrypt.hashSync("admin1234", 10);
    await stmt.insertUser.run("admin", hash, "관리자", "전체 센터 관리", "admin", null, new Date().toISOString());
    console.log("기본 관리자 계정 생성됨 -> id: admin / password: admin1234 (로그인 후 꼭 변경하세요)");
  }
}

// 고정 관리자 계정 2개 자동 생성/보정 (id: fnc / tjrrmssl, 비밀번호: 1111)
// 이미 존재하면 건드리지 않고, 없을 때만 새로 만듭니다.
async function seedFixedAdmins() {
  const fixedAccounts = [
    { id: "fnc", password: "1111", name: "fnc 관리자", centerName: "전체 센터 관리" },
    { id: "tjrrmssl", password: "1111", name: "tjrrmssl 관리자", centerName: "전체 센터 관리" },
  ];
  for (const acc of fixedAccounts) {
    const exists = await stmt.getUserById.get(acc.id);
    if (!exists) {
      const hash = bcrypt.hashSync(acc.password, 10);
      await stmt.insertUser.run(acc.id, hash, acc.name, acc.centerName, "admin", null, new Date().toISOString());
      console.log(`고정 관리자 계정 생성됨 -> id: ${acc.id} / password: ${acc.password}`);
    }
  }
}

// 최초 실행 시 예시 게시글/자주쓰는 사이트 기본값 등록 (모두 비어있을 때만)
async function seedBoard() {
  if ((await stmt.countPosts.get()).c === 0) {
    const now = new Date().toISOString();
    const samples = [
      ["공지", "9월 정기 안전점검 일정 안내"],
      ["서식", "근태 매트릭스 최신 양식 업로드"],
      ["공유", "추석 연휴 물류 일정 조정 건"],
      ["서식", "사고경위서 작성 양식(개정판)"],
      ["공유", "아워홈 WMS 점검 안내(9/25 새벽)"],
    ];
    for (const [category, title] of samples) {
      await stmt.insertPost.run(category, title, "admin", "관리자", now, null, null, null);
    }
  }
}

// 자주쓰는 사이트 기본(고정) 목록 - 삭제 불가, 이름/설명/주소는 화면에서 수정 가능.
// key로 구분하기 때문에 주소를 수정해도 다시 만들어지지 않고, 목록에 새 기본 사이트를 추가하면 다음 시작 때 자동으로 들어갑니다.
const DEFAULT_LINKS = [
  { key: "ohlog", name: "아워홈 WMS", desc: "OurHome Logistics (OHLOG)", url: "http://osis.ourhome.co.kr/ohlog/LinkedLogin.jsp" },
  { key: "groupware", name: "그룹웨어", desc: "아워홈 그룹웨어", url: "http://ep.ourhome.co.kr/loginForm.do" },
  { key: "safety", name: "FNC 안전교육", desc: "에프앤씨시스템", url: "https://fncsystem.hricube.co.kr/user/v2/Main.do" },
];
async function ensureDefaultLinks() {
  await stmt.deleteSampleLinks.run(); // 예전 예시(example.com) 링크 정리
  // 잘못 등록됐던 FNC 안전교육 주소(GitHub 소스 페이지)를 올바른 주소로 교정 - 직접 수정한 적 없을 때만 바뀝니다.
  const wrongSafetyUrl = "https://github.com/tjrrmssl4205-bot/fnc-system.com/blob/main/backend/server.js";
  const safetyRow = await stmt.getLinkByKey.get("safety");
  if (safetyRow && safetyRow.url === wrongSafetyUrl) {
    const fix = DEFAULT_LINKS.find((d) => d.key === "safety");
    await stmt.updateLink.run(fix.name, fix.desc, fix.url, safetyRow.id);
  }
  // 키 없이 만들어졌던 예전 고정 사이트(WMS, 그룹웨어)에 키를 붙입니다. (이미 주소를 수정했어도 중복 생성 방지)
  const legacyKeys = ["ohlog", "groupware"];
  const legacyRows = (await stmt.listLegacyPinnedLinks.all()).slice(0, legacyKeys.length);
  for (let i = 0; i < legacyRows.length; i++) {
    if (!(await stmt.getLinkByKey.get(legacyKeys[i]))) await stmt.setLinkKey.run(legacyKeys[i], legacyRows[i].id);
  }
  for (const d of DEFAULT_LINKS) {
    if (await stmt.getLinkByKey.get(d.key)) continue;
    const sameUrl = await stmt.getLinkByUrl.get(d.url);
    if (sameUrl) {
      await stmt.setLinkKey.run(d.key, sameUrl.id);
    } else {
      const nextOrder = (await stmt.maxLinkOrder.get()).m + 1;
      await stmt.insertLink.run(d.name, d.desc, d.url, nextOrder, 1, new Date().toISOString());
      const added = await stmt.getLinkByUrl.get(d.url);
      if (added) await stmt.setLinkKey.run(d.key, added.id);
    }
  }
}

// 예전 데이터(순서값 없음)에 순서를 한 번만 채워줍니다.
async function backfillLinkOrder() {
  const rows = await stmt.nullOrderLinks.all();
  for (const r of rows) await stmt.updateLinkOrder.run(r.id, r.id);
}

// 일일 마감보고 센터 목록 최초 기본값 (실제 6개 물류센터로 고정) - 이미 설정이 있으면 건드리지 않습니다.
const DEFAULT_DAILY_CENTERS = [
  { id: "dongseoul", name: "동서울 물류센터" },
  { id: "yongin2", name: "용인2 물류센터" },
  { id: "ansan", name: "안산 물류센터" },
  { id: "gyeryong", name: "계룡 물류센터" },
  { id: "honam", name: "호남 물류센터" },
  { id: "namosan", name: "남오산 물류센터" },
];
async function seedDailyConfig() {
  const row = await stmt.getDailyConfig.get();
  if (!row) {
    const json = JSON.stringify({ centers: DEFAULT_DAILY_CENTERS, targetEnd: 22 * 60 });
    await stmt.upsertDailyConfig.run({ json, updatedAt: new Date().toISOString() });
    console.log("일일 마감보고 기본 센터 목록 생성됨 (동서울/용인2/안산/계룡/호남/남오산)");
  }
}

app.use(cors());               // 대시보드가 다른 도메인(GitHub Pages)에서 호출하므로 CORS 허용
// 대시보드가 text/plain으로 보내는 경우(CORS preflight 회피)도 JSON으로 파싱되게 처리
app.use(express.json({ limit: "12mb", type: ["application/json", "text/plain"] }));

// ---------- 인증 미들웨어 ----------
function requireAuth(req, res, next) {
  const header = req.headers.authorization || "";
  let token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token && req.query.token) token = req.query.token; // 첨부파일 다운로드 링크(<a>)용
  if (!token) return res.status(401).json({ ok: false, error: "로그인이 필요합니다." });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch (e) {
    return res.status(401).json({ ok: false, error: "세션이 만료되었습니다. 다시 로그인해주세요." });
  }
}
// 권한: admin(관리자) / general(일반·센터) / partner(소속사·협력업체: 일일보고현황·TBM 조회 전용)
function normRole(role) {
  return role === "admin" ? "admin" : role === "partner" ? "partner" : "general";
}
function denyPartner(req, res, next) {
  if (req.user && req.user.role === "partner") {
    return res.status(403).json({ ok: false, error: "협력업체(소속사) 계정은 조회만 할 수 있습니다." });
  }
  next();
}
function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== "admin") {
    return res.status(403).json({ ok: false, error: "관리자만 접근할 수 있습니다." });
  }
  next();
}

// ---------- 로그인 ----------
app.post("/api/login", async (req, res) => {
  const { id, password } = req.body || {};
  if (!id || !password) {
    return res.status(400).json({ ok: false, error: "센터 ID와 비밀번호를 입력하세요." });
  }
  const user = await stmt.getUserById.get(id);
  if (!user || !bcrypt.compareSync(password, user.passwordHash)) {
    return res.status(401).json({ ok: false, error: "센터 ID 또는 비밀번호가 올바르지 않습니다." });
  }
  const token = jwt.sign(
    { id: user.id, name: user.name, role: user.role, centerName: user.centerName },
    JWT_SECRET,
    { expiresIn: "7d" }
  );
  res.json({ ok: true, token, id: user.id, name: user.name, role: user.role, centerName: user.centerName });
});

// ---------- 센터 계정관리 (관리자 전용) ----------
app.get("/api/users", requireAuth, requireAdmin, async (req, res) => {
  res.json(await stmt.listUsers.all());
});

app.post("/api/users", requireAuth, requireAdmin, async (req, res) => {
  const { id, password, name, centerName, role, centerId } = req.body || {};
  if (!id || !password || !name) {
    return res.status(400).json({ ok: false, error: "센터 ID, 이름, 비밀번호는 필수입니다." });
  }
  const exists = await stmt.getUserById.get(id);
  if (exists) {
    return res.status(409).json({ ok: false, error: "이미 존재하는 센터 ID입니다." });
  }
  const hash = bcrypt.hashSync(password, 10);
  await stmt.insertUser.run(id, hash, name, centerName || "", normRole(role), centerId || null, new Date().toISOString());
  res.json({ ok: true });
});

app.put("/api/users/:id", requireAuth, requireAdmin, async (req, res) => {
  const targetId = req.params.id;
  const existing = await stmt.getUserById.get(targetId);
  if (!existing) return res.status(404).json({ ok: false, error: "계정을 찾을 수 없습니다." });

  const { password, name, centerName, role, centerId } = req.body || {};
  const newName = name || existing.name;
  const newCenter = centerName != null ? centerName : existing.centerName;
  const newRole = role ? normRole(role) : existing.role;
  const newCenterId = centerId !== undefined ? (centerId || null) : existing.centerId;
  const newHash = password ? bcrypt.hashSync(password, 10) : existing.passwordHash;

  await stmt.updateUser.run(newHash, newName, newCenter, newRole, newCenterId, targetId);
  res.json({ ok: true });
});

app.delete("/api/users/:id", requireAuth, requireAdmin, async (req, res) => {
  const targetId = req.params.id;
  const adminCount = (await stmt.countAdmins.get()).c;
  const target = await stmt.getUserById.get(targetId);
  if (!target) return res.status(404).json({ ok: false, error: "계정을 찾을 수 없습니다." });
  if (target.role === "admin" && adminCount <= 1) {
    return res.status(400).json({ ok: false, error: "마지막 관리자 계정은 삭제할 수 없습니다." });
  }
  await stmt.deleteUser.run(targetId);
  res.json({ ok: true });
});

// 내 계정 정보 (일일보고 - 로그인한 사람이 자기 담당 센터를 고르고, 다음 로그인부터 기억하기 위함)
app.get("/api/users/me", requireAuth, async (req, res) => {
  const user = await stmt.getUserById.get(req.user.id);
  if (!user) return res.status(404).json({ ok: false, error: "계정을 찾을 수 없습니다." });
  const sc = await scopeOf(user);
  res.json({ id: user.id, name: user.name, centerName: user.centerName, centerId: sc.centerId, role: user.role, allCenters: sc.all });
});

// 내 담당 센터 지정/변경 (일반 계정이 일일보고 첫 로그인 시 직접 선택)
app.put("/api/users/me/center", requireAuth, async (req, res) => {
  const { centerId } = req.body || {};
  if (!centerId || typeof centerId !== "string") {
    return res.status(400).json({ ok: false, error: "센터를 선택하세요." });
  }
  await stmt.updateOwnCenter.run(centerId, req.user.id);
  res.json({ ok: true });
});

// ---------- 게시판 ----------
app.get("/api/posts", requireAuth, async (req, res) => {
  res.json(await stmt.listPosts.all());
});

app.post("/api/posts", requireAuth, denyPartner, async (req, res) => {
  const { category, title, attachmentName, attachmentType, attachmentData } = req.body || {};
  if (!title) {
    return res.status(400).json({ ok: false, error: "제목을 입력하세요." });
  }
  // 첨부파일은 base64로 DB에 저장 (대략 8MB 이하 권장 - Free 요금제 메모리 한도 고려)
  await stmt.insertPost.run(
    category || "공유",
    title,
    req.user.id,
    req.user.name,
    new Date().toISOString(),
    attachmentName || null,
    attachmentType || null,
    attachmentData || null
  );
  res.json({ ok: true });
});

// 첨부파일 다운로드 (인증: Authorization 헤더 또는 ?token= 쿼리)
app.get("/api/posts/:id/attachment", requireAuth, async (req, res) => {
  const post = await stmt.getPostById.get(req.params.id);
  if (!post || !post.attachmentData) {
    return res.status(404).json({ ok: false, error: "첨부파일을 찾을 수 없습니다." });
  }
  const buffer = Buffer.from(post.attachmentData, "base64");
  res.setHeader("Content-Type", post.attachmentType || "application/octet-stream");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="${encodeURIComponent(post.attachmentName || "file")}"`
  );
  res.send(buffer);
});

app.delete("/api/posts/:id", requireAuth, denyPartner, async (req, res) => {
  const post = await stmt.getPostById.get(req.params.id);
  if (!post) return res.status(404).json({ ok: false, error: "게시글을 찾을 수 없습니다." });
  if (req.user.role !== "admin" && post.authorId !== req.user.id) {
    return res.status(403).json({ ok: false, error: "본인 글만 삭제할 수 있습니다." });
  }
  await stmt.deletePost.run(req.params.id);
  res.json({ ok: true });
});

// ---------- 내 메모장 / 해야할일 (로그인한 본인 것만) ----------
app.get("/api/memo", requireAuth, async (req, res) => {
  const row = await stmt.getMemo.get(req.user.id);
  res.json({ content: row ? row.content : "", updatedAt: row ? row.updatedAt : null });
});

app.put("/api/memo", requireAuth, async (req, res) => {
  const { content } = req.body || {};
  if (typeof content !== "string" || content.length > 20000) {
    return res.status(400).json({ ok: false, error: "메모는 2만자 이내 텍스트여야 합니다." });
  }
  await stmt.upsertMemo.run({ userId: req.user.id, content, updatedAt: new Date().toISOString() });
  res.json({ ok: true });
});

app.get("/api/todos", requireAuth, async (req, res) => {
  res.json(await stmt.listTodos.all(req.user.id));
});

app.post("/api/todos", requireAuth, async (req, res) => {
  const text = String((req.body || {}).text || "").trim();
  if (!text) return res.status(400).json({ ok: false, error: "할 일 내용을 입력하세요." });
  if (text.length > 300) return res.status(400).json({ ok: false, error: "할 일은 300자 이내로 입력하세요." });
  if ((await stmt.countTodos.get(req.user.id)).c >= 300) {
    return res.status(400).json({ ok: false, error: "할 일은 최대 300개까지 등록할 수 있습니다." });
  }
  await stmt.insertTodo.run(req.user.id, text, new Date().toISOString());
  res.json({ ok: true });
});

app.put("/api/todos/:id", requireAuth, async (req, res) => {
  const todo = await stmt.getTodo.get(req.params.id);
  if (!todo || todo.userId !== req.user.id) return res.status(404).json({ ok: false, error: "항목을 찾을 수 없습니다." });
  await stmt.setTodoDone.run((req.body || {}).done ? 1 : 0, todo.id);
  res.json({ ok: true });
});

app.delete("/api/todos/:id", requireAuth, async (req, res) => {
  const todo = await stmt.getTodo.get(req.params.id);
  if (!todo || todo.userId !== req.user.id) return res.status(404).json({ ok: false, error: "항목을 찾을 수 없습니다." });
  await stmt.deleteTodo.run(todo.id);
  res.json({ ok: true });
});

// ---------- 자주쓰는 사이트 ----------
app.get("/api/links", requireAuth, async (req, res) => {
  res.json(await stmt.listLinks.all());
});

app.post("/api/links", requireAuth, async (req, res) => {
  const { name, desc, url } = req.body || {};
  if (!name || !url) {
    return res.status(400).json({ ok: false, error: "사이트 이름과 URL은 필수입니다." });
  }
  const nextOrder = (await stmt.maxLinkOrder.get()).m + 1;
  await stmt.insertLink.run(name, desc || "", url, nextOrder, 0, new Date().toISOString());
  res.json({ ok: true });
});

// 자주쓰는 사이트 순서 변경 (드래그로 재배열한 결과를 id 배열로 받아 순서를 저장)
app.put("/api/links/reorder", requireAuth, async (req, res) => {
  const { order } = req.body || {};
  if (!Array.isArray(order) || order.length === 0) {
    return res.status(400).json({ ok: false, error: "정렬 순서 목록이 필요합니다." });
  }
  for (let idx = 0; idx < order.length; idx++) await stmt.updateLinkOrder.run(idx + 1, order[idx]);
  res.json({ ok: true });
});

// 자주쓰는 사이트 수정 (기본/고정 사이트도 이름·설명·주소 수정 가능, 삭제만 불가)
app.put("/api/links/:id", requireAuth, async (req, res) => {
  const link = await stmt.getLinkById.get(req.params.id);
  if (!link) return res.status(404).json({ ok: false, error: "사이트를 찾을 수 없습니다." });
  const { name, desc, url } = req.body || {};
  if (!name || !url) {
    return res.status(400).json({ ok: false, error: "사이트 이름과 URL은 필수입니다." });
  }
  await stmt.updateLink.run(String(name).trim(), String(desc || "").trim(), String(url).trim(), link.id);
  res.json({ ok: true });
});

app.delete("/api/links/:id", requireAuth, async (req, res) => {
  const link = await stmt.getLinkById.get(req.params.id);
  if (link && link.pinned) {
    return res.status(403).json({ ok: false, error: "기본(고정) 사이트는 삭제할 수 없습니다." });
  }
  await stmt.deleteLink.run(req.params.id);
  res.json({ ok: true });
});

// ---------- 일일 마감보고 (센터 일일 마감보고 툴 - 서버 공유 저장) ----------
// 항목 목록 전체 반환: [{ center, date, ...entry필드, updatedAt }]
app.get("/api/daily/entries", requireAuth, async (req, res) => {
  const rows = await stmt.listDailyEntries.all();
  const result = rows.map((r) => {
    let data = {};
    try { data = JSON.parse(r.json); } catch (e) { data = {}; }
    return { center: r.center, date: r.date, updatedAt: r.updatedAt, ...data };
  });
  res.json(result);
});

// 항목 저장(업서트): body = { center, date, ...entry필드 }
app.post("/api/daily/entries", requireAuth, denyPartner, async (req, res) => {
  const { center, date, ...entry } = req.body || {};
  if (!center || !date) {
    return res.status(400).json({ ok: false, error: "center와 date는 필수입니다." });
  }
  const json = JSON.stringify(entry);
  const updatedAt = new Date().toISOString();
  await stmt.upsertDailyEntry.run({ center, date, json, updatedAt });
  res.json({ ok: true });
});

// 항목 삭제
app.delete("/api/daily/entries/:center/:date", requireAuth, denyPartner, async (req, res) => {
  await stmt.deleteDailyEntry.run(req.params.center, req.params.date);
  res.json({ ok: true });
});

// 설정(센터 목록, 목표 마감시간 등) 조회/저장 - 회사 전체 공용 설정 1개
app.get("/api/daily/config", requireAuth, async (req, res) => {
  const row = await stmt.getDailyConfig.get();
  if (!row) return res.json(null);
  try {
    res.json(JSON.parse(row.json));
  } catch (e) {
    res.status(500).json({ ok: false, error: "설정을 읽는 중 오류가 발생했습니다." });
  }
});

app.post("/api/daily/config", requireAuth, denyPartner, async (req, res) => {
  const payload = req.body;
  if (!payload || typeof payload !== "object") {
    return res.status(400).json({ ok: false, error: "invalid JSON body" });
  }
  const json = JSON.stringify(payload);
  const updatedAt = new Date().toISOString();
  await stmt.upsertDailyConfig.run({ json, updatedAt });
  res.json({ ok: true });
});

// ---------- 월별 휴무 계획표 (센터별) ----------
// 관리자는 모든 센터, 일반 계정은 본인 담당 센터(centerId)만 읽고 수정할 수 있습니다.
// 전체 센터 열람: 관리자 + (담당 센터 미지정 또는 소속/센터명에 "전체" 포함). 그 외는 담당 센터만.
// 소속/센터명이 "협력사 / 물류센터" 형식이면 물류센터 쪽을 기준으로 센터를 고정 (예: "JDH / 남오산 물류센터" → namosan)
const normCenterName = (t) => String(t || "").replace(/\s+/g, "").replace(/물류센터|센터/g, "");
async function centerList() {
  try { const row = await stmt.getDailyConfig.get(); const c = JSON.parse(row.json).centers; if (Array.isArray(c) && c.length) return c; } catch (e) {}
  return DEFAULT_DAILY_CENTERS;
}
async function resolveCenterId(u) {
  if (!u) return null;
  const name = String(u.centerName || "");
  if (name.includes("/")) {
    const parts = name.split("/").map((x) => x.trim()).filter(Boolean);
    const centers = await centerList();
    const cand = parts.filter((x) => /센터/.test(x)).concat(parts.slice().reverse());
    for (const part of cand) {
      const n = normCenterName(part);
      if (!n) continue;
      const hit = centers.find((c) => normCenterName(c.name) === n) || centers.find((c) => n.includes(normCenterName(c.name)) && normCenterName(c.name));
      if (hit) return hit.id;
    }
  }
  return u.centerId || null;
}
// 센터 계정·협력사는 항상 소속 센터로 고정. 전체 열람은 관리자 중 소속/센터명에 "전체"가 있거나 센터가 없는 계정만
async function scopeOf(u) {
  const centerId = await resolveCenterId(u);
  const all = !!u && u.role === "admin" && (/전체/.test(u.centerName || "") || !centerId);
  return { centerId, all };
}
async function checkOffdayAccess(req, res, center) {
  const me0 = await stmt.getUserById.get(req.user.id);
  const sc = await scopeOf(me0);
  if (sc.all) return true;
  const me = me0 ? { ...me0, centerId: sc.centerId } : me0;
  if (!me || !me.centerId) {
    res.status(403).json({ ok: false, error: "담당 센터가 지정되지 않았습니다. 일일보고현황에서 담당 센터를 먼저 선택하세요." });
    return false;
  }
  if (me.centerId !== center) {
    res.status(403).json({ ok: false, error: "소속 센터 기록만 볼 수 있습니다." });
    return false;
  }
  return true;
}
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

app.get("/api/offday/:center", requireAuth, async (req, res) => {
  if (!(await checkOffdayAccess(req, res, req.params.center))) return;
  const rows = await stmt.listOffdayMonths.all(req.params.center);
  res.json(rows.map((r) => {
    let data = {};
    try { data = JSON.parse(r.json); } catch (e) { data = {}; }
    return { month: r.month, data };
  }));
});

app.put("/api/offday/:center/:month", requireAuth, denyPartner, async (req, res) => {
  const { center, month } = req.params;
  if (!MONTH_RE.test(month)) return res.status(400).json({ ok: false, error: "월 형식이 올바르지 않습니다." });
  if (!(await checkOffdayAccess(req, res, center))) return;
  const data = (req.body || {}).data;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return res.status(400).json({ ok: false, error: "저장할 데이터가 없습니다." });
  }
  // 날짜(1~31) 키와 문자열 값만 허용
  const clean = {};
  for (const [k, v] of Object.entries(data)) {
    if (/^(?:[1-9]|[12]\d|3[01])$/.test(k) && typeof v === "string" && v.trim()) clean[k] = v.slice(0, 500);
  }
  await stmt.upsertOffday.run({ center, month, json: JSON.stringify(clean), updatedAt: new Date().toISOString() });
  res.json({ ok: true });
});

app.delete("/api/offday/:center/:month", requireAuth, denyPartner, async (req, res) => {
  const { center, month } = req.params;
  if (!MONTH_RE.test(month)) return res.status(400).json({ ok: false, error: "월 형식이 올바르지 않습니다." });
  if (!(await checkOffdayAccess(req, res, center))) return;
  await stmt.deleteOffday.run(center, month);
  res.json({ ok: true });
});

// ---------- TBM (작업 전 안전점검) ----------
// 관리자는 모든 센터·모든 날짜, 일반 계정은 본인 담당 센터의 오늘(한국시간) 기록만 저장할 수 있습니다.
// 기본 구역 (센터에 구역 목록이 없을 때 처음 한 번 등록됨). test = 테스트용(대시보드·기록부 제외, 항상 허용)
const TBM_DEFAULT_ZONES = [
  ["inb", "입고", "지게차 · EPT · 도크 레벨러 · 도크 문", "안전모 · 안전화 · 장갑"],
  ["sang", "상온", "지게차 · EPT · 대차 · 랙", "안전모 · 안전화 · 장갑"],
  ["jang", "냉장", "지게차 · EPT · 롤테이너 · 리프트", "안전모 · 안전화 · 보온 장갑"],
  ["dong", "냉동", "지게차 · EPT · 감금벨 · 승강기", "방한복 · 방한장갑 · 방한화"],
  ["pick1", "1층피킹정규", "지게차 · EPT · 롤테이너 · 리프트", "안전모 · 안전화 · 보온 장갑"],
  ["pick1a", "1층피킹파트1", "지게차 · EPT · 롤테이너 · 리프트", "안전모 · 안전화 · 보온 장갑"],
  ["pick1b", "1층피킹파트2", "지게차 · EPT · 롤테이너 · 리프트", "안전모 · 안전화 · 보온 장갑"],
  ["ya", "야간", "지게차 · EPT · 롤테이너 · 승강기", "방한복 · 안전화 · 안전모"],
];
const TEST_ZONE = { k: "test", name: "테스트", eq: "지게차 · EPT · 롤테이너 · 승강기", pp: "방한복 · 안전화 · 안전모" };
const zoneStmt = {
  list: P("SELECT k, name, eq, pp, ord FROM tbm_zones WHERE center = ? AND active = 1 ORDER BY ord, k"),
  any: P("SELECT COUNT(*) AS c FROM tbm_zones WHERE center = ?"),
  get: P("SELECT * FROM tbm_zones WHERE center = ? AND k = ?"),
  insert: P("INSERT INTO tbm_zones (center, k, name, eq, pp, ord, active) VALUES (?, ?, ?, ?, ?, ?, 1)"),
  update: P("UPDATE tbm_zones SET name = ?, eq = ?, pp = ? WHERE center = ? AND k = ?"),
  deactivate: P("UPDATE tbm_zones SET active = 0 WHERE center = ? AND k = ?"),
  maxOrd: P("SELECT COALESCE(MAX(ord), 0) AS m FROM tbm_zones WHERE center = ?"),
};
// 동서울 외 센터는 초기 상태(빈 파트)에서 센터별로 직접 세팅.
// 예전에 자동으로 들어간 동서울 기본 파트 중, 점검 기록·QR이 없는 것만 정리 (기록 있는 파트는 보존)
// 저장공간 관리: 6개월 지난 TBM 사진은 자동 삭제 (점검 기록은 그대로 보존)
const TBM_PHOTO_KEEP_MONTHS = 6;
async function purgeOldTbmPhotos() {
  const t = new Date(Date.now() + 9 * 3600 * 1000);
  t.setUTCMonth(t.getUTCMonth() - TBM_PHOTO_KEEP_MONTHS);
  const cut = t.toISOString().slice(0, 10);
  const r = await db.execute({ sql: "DELETE FROM tbm_photos WHERE date < ?", args: [cut] });
  if (r.rowsAffected) console.log(`TBM 사진 정리: ${cut} 이전 ${r.rowsAffected}장 삭제`);
}

async function resetNonDongseoulDefaultZones() {
  const keys = TBM_DEFAULT_ZONES.map((z) => z[0]);
  const ph = keys.map(() => "?").join(",");
  const rs = await db.execute({
    sql: `SELECT center, k FROM tbm_zones WHERE center <> 'dongseoul' AND k IN (${ph})`,
    args: keys,
  });
  for (const row of rs.rows) {
    const center = row.center ?? row[0], k = row.k ?? row[1];
    const used = await db.execute({
      sql: `SELECT (SELECT COUNT(*) FROM tbm_entries WHERE center = ? AND zone = ?) +
                   (SELECT COUNT(*) FROM tbm_devices WHERE center = ? AND zone = ? AND revoked = 0) AS c`,
      args: [center, k, center, k],
    });
    const c = Number(used.rows[0].c ?? used.rows[0][0]);
    if (c === 0) {
      await db.execute({ sql: "DELETE FROM tbm_zones WHERE center = ? AND k = ?", args: [center, k] });
      console.log(`TBM 초기화: ${center}/${k} 기본 파트 제거`);
    }
  }
}

async function tbmZones(center) {
  // 기본 구역은 동서울만 자동 등록. 다른 센터(남오산 등)는 관리자가 파트를 새로 추가
  if (center === "dongseoul" && (await zoneStmt.any.get(center)).c === 0) {
    let i = 0;
    for (const [k, name, eq, pp] of TBM_DEFAULT_ZONES) await zoneStmt.insert.run(center, k, name, eq, pp, ++i * 10);
  }
  return zoneStmt.list.all(center);
}
async function tbmZone(center, k) {
  if (k === TEST_ZONE.k) return TEST_ZONE;
  return (await tbmZones(center)).find((z) => z.k === k) || null;
}
const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const tbmStmt = {
  listMonth: P("SELECT date, zone, json, updatedAt, updatedBy FROM tbm_entries WHERE center = ? AND date LIKE ? ORDER BY date ASC"),
  upsert: P(`
    INSERT INTO tbm_entries (center, date, zone, json, updatedAt, updatedBy)
    VALUES (@center, @date, @zone, @json, @updatedAt, @updatedBy)
    ON CONFLICT(center, date, zone) DO UPDATE SET json = excluded.json, updatedAt = excluded.updatedAt, updatedBy = excluded.updatedBy
  `),
};
function cleanTbm(d) {
  const okv = (v) => (v === "g" || v === "b" ? v : "");
  const txt = (v) => (typeof v === "string" ? v.slice(0, 300) : "");
  return {
    h: okv(d.h), e: okv(d.e), p: okv(d.p),
    ha: txt(d.ha), ea: txt(d.ea), pa: txt(d.pa),
    n: Math.max(0, Math.min(999, parseInt(d.n, 10) || 0)),
    leader: txt(d.leader).slice(0, 30),
  };
}
function todayKST() {
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}
app.get("/api/tbm/:center", requireAuth, async (req, res) => {
  if (!(await checkOffdayAccess(req, res, req.params.center))) return;
  const month = String(req.query.month || todayKST().slice(0, 7));
  if (!MONTH_RE.test(month)) return res.status(400).json({ ok: false, error: "월 형식이 올바르지 않습니다." });
  const rows = await tbmStmt.listMonth.all(req.params.center, month + "-%");
  res.json(rows.map((r) => {
    let data = {};
    try { data = JSON.parse(r.json); } catch (e) { data = {}; }
    return { date: r.date, zone: r.zone, data, updatedAt: r.updatedAt, updatedBy: r.updatedBy };
  }));
});
app.put("/api/tbm/:center/:date/:zone", requireAuth, denyPartner, async (req, res) => {
  const { center, date, zone } = req.params;
  if (!DATE_RE.test(date)) return res.status(400).json({ ok: false, error: "날짜 형식이 올바르지 않습니다." });
  if (!(await tbmZone(center, zone))) return res.status(400).json({ ok: false, error: "구역이 올바르지 않습니다." });
  if (!(await checkOffdayAccess(req, res, center))) return;
  if (req.user.role !== "admin" && date !== todayKST()) {
    return res.status(403).json({ ok: false, error: "지난 날짜 기록은 관리자만 수정할 수 있습니다." });
  }
  const clean = cleanTbm((req.body || {}).data || {});
  // 관리자 수정은 휴대폰 입력 시각(phoneAt)을 바꾸지 않음
  const prev = await devStmt.getOne.get(center, date, zone);
  if (prev) { try { const pj = JSON.parse(prev.json); if (pj.phoneAt) clean.phoneAt = pj.phoneAt; if (pj.phoneStartAt) clean.phoneStartAt = pj.phoneStartAt; } catch (e) {} }
  await tbmStmt.upsert.run({ center, date, zone, json: JSON.stringify(clean), updatedAt: new Date().toISOString(), updatedBy: req.user.name || req.user.id });
  res.json({ ok: true });
});

// ---------- TBM 휴대폰 자동로그인 (등록키) ----------
// 관리자 또는 해당 센터 계정이 구역별 등록 QR(링크)을 발급하면, 파트장 휴대폰은 그 키로만 "오늘 자기 구역 TBM"을 읽고 저장할 수 있습니다.
const crypto = require("crypto");
const devStmt = {
  insert: P("INSERT INTO tbm_devices (code, center, zone, createdAt, createdBy, revoked) VALUES (?, ?, ?, ?, ?, 0)"),
  revokeZone: P("UPDATE tbm_devices SET revoked = 1 WHERE center = ? AND zone = ? AND revoked = 0"),
  revokeCode: P("UPDATE tbm_devices SET revoked = 1 WHERE code = ?"),
  listCenter: P("SELECT code, zone, createdAt, createdBy, lastUsedAt FROM tbm_devices WHERE center = ? AND revoked = 0 ORDER BY zone"),
  get: P("SELECT * FROM tbm_devices WHERE code = ? AND revoked = 0"),
  touch: P("UPDATE tbm_devices SET lastUsedAt = ? WHERE code = ?"),
  getOne: P("SELECT date, zone, json, updatedAt, updatedBy FROM tbm_entries WHERE center = ? AND date = ? AND zone = ?"),
  phoneGet: P("SELECT * FROM tbm_device_phones WHERE code = ? AND did = ?"),
  phoneCount: P("SELECT COUNT(*) AS c FROM tbm_device_phones WHERE code = ?"),
  phoneAdd: P("INSERT INTO tbm_device_phones (code, did, firstAt, lastAt) VALUES (?, ?, ?, ?)"),
  phoneTouch: P("UPDATE tbm_device_phones SET lastAt = ? WHERE code = ? AND did = ?"),
  phoneClear: P("DELETE FROM tbm_device_phones WHERE code = ?"),
  phoneCountsCenter: P("SELECT p.code AS code, COUNT(*) AS c FROM tbm_device_phones p JOIN tbm_devices d ON d.code = p.code WHERE d.center = ? AND d.revoked = 0 GROUP BY p.code"),
};
const TBM_MAX_PHONES = 6; // QR 1개로 등록할 수 있는 휴대폰 수
app.get("/api/tbm-dev/:center", requireAuth, denyPartner, async (req, res) => {
  if (!(await checkOffdayAccess(req, res, req.params.center))) return;
  const list = await devStmt.listCenter.all(req.params.center);
  const counts = await devStmt.phoneCountsCenter.all(req.params.center);
  res.json(list.map((d) => ({ ...d, phones: (counts.find((c) => c.code === d.code) || {}).c || 0, maxPhones: TBM_MAX_PHONES })));
});
// 같은 QR은 유지하고 등록된 휴대폰만 비우기 (사람이 바뀌었을 때)
app.delete("/api/tbm-dev/:center/:zone/phones", requireAuth, denyPartner, async (req, res) => {
  if (!(await checkOffdayAccess(req, res, req.params.center))) return;
  const list = await devStmt.listCenter.all(req.params.center);
  const d = list.find((x) => x.zone === req.params.zone);
  if (d) await devStmt.phoneClear.run(d.code);
  res.json({ ok: true });
});
app.post("/api/tbm-dev/:center/:zone", requireAuth, denyPartner, async (req, res) => {
  const { center, zone } = req.params;
  if (!(await checkOffdayAccess(req, res, center))) return;
  if (!(await tbmZone(center, zone))) return res.status(400).json({ ok: false, error: "구역이 올바르지 않습니다." });
  await devStmt.revokeZone.run(center, zone); // 재발급 시 이전 휴대폰 등록은 무효
  const code = crypto.randomBytes(18).toString("hex");
  await devStmt.insert.run(code, center, zone, new Date().toISOString(), req.user.name || req.user.id);
  res.json({ ok: true, code });
});
app.delete("/api/tbm-dev/:center/:zone", requireAuth, denyPartner, async (req, res) => {
  if (!(await checkOffdayAccess(req, res, req.params.center))) return;
  await devStmt.revokeZone.run(req.params.center, req.params.zone);
  res.json({ ok: true });
});
async function requireDevice(req, res, next) {
  const code = String(req.headers["x-tbm-key"] || "");
  if (!/^[0-9a-f]{36}$/.test(code)) return res.status(401).json({ ok: false, error: "등록되지 않은 휴대폰입니다." });
  const dev = await devStmt.get.get(code);
  if (!dev) return res.status(401).json({ ok: false, error: "등록이 해제된 휴대폰입니다. 소장님께 새 등록 QR을 받아 주세요." });
  if (!(await tbmZone(dev.center, dev.zone))) return res.status(401).json({ ok: false, error: "삭제된 구역입니다. 소장님께 새 등록 QR을 받아 주세요." });
  // 휴대폰 식별값(브라우저에 저장된 임의값)으로 QR 1개당 최대 6대까지만 허용
  const did = String(req.headers["x-tbm-device"] || "");
  if (!/^[0-9a-f]{16,64}$/.test(did)) return res.status(400).json({ ok: false, error: "화면을 새로고침해 주세요." });
  const now = new Date().toISOString();
  const known = await devStmt.phoneGet.get(code, did);
  if (!known) {
    const cnt = (await devStmt.phoneCount.get(code)).c;
    if (cnt >= TBM_MAX_PHONES) {
      return res.status(403).json({ ok: false, full: true, error: "이 QR은 이미 " + TBM_MAX_PHONES + "명이 등록했습니다. 소장님께 등록 인원 정리를 요청하세요." });
    }
    await devStmt.phoneAdd.run(code, did, now, now);
  } else {
    devStmt.phoneTouch.run(now, code, did).catch(() => {});
  }
  req.dev = dev;
  devStmt.touch.run(now, code).catch(() => {});
  next();
}
app.get("/api/tbm-m/today", requireDevice, async (req, res) => {
  const { center, zone } = req.dev;
  const date = todayKST();
  const cfg = await stmt.getDailyConfig.get();
  let centerName = center;
  try { const c = (JSON.parse(cfg.json).centers || []).find((x) => x.id === center); if (c) centerName = c.name; } catch (e) {}
  const row = await devStmt.getOne.get(center, date, zone);
  let data = null;
  if (row) { try { data = JSON.parse(row.json); } catch (e) { data = null; } }
  const zi = (await tbmZone(center, zone)) || {};
  res.json({ ok: true, center, centerName, zone, zoneName: zi.name || zone, eq: zi.eq || "", pp: zi.pp || "", date, data });
});
app.put("/api/tbm-m/today", requireDevice, async (req, res) => {
  const { center, zone } = req.dev;
  const clean = cleanTbm((req.body || {}).data || {});
  const now = new Date().toISOString();
  clean.phoneAt = now; // 휴대폰으로 마지막 입력한 시각
  // TBM 시작 시각 = 그날 휴대폰 첫 입력 (교육시간 10분으로 표기)
  const prevRow = await devStmt.getOne.get(center, todayKST(), zone);
  let startAt = now;
  if (prevRow) { try { const pj = JSON.parse(prevRow.json); if (pj.phoneStartAt) startAt = pj.phoneStartAt; else if (pj.phoneAt) startAt = pj.phoneAt; } catch (e) {} }
  clean.phoneStartAt = startAt;
  await tbmStmt.upsert.run({ center, date: todayKST(), zone, json: JSON.stringify(clean), updatedAt: now, updatedBy: (((await tbmZone(center, zone)) || {}).name || zone) + " 휴대폰" });
  res.json({ ok: true });
});

// ---------- TBM 현장 사진 ----------
const TBM_MAX_PHOTOS = 3; // 휴대폰에서 올리는 사진 (파트·날짜당)
const TBM_MAX_PHOTOS_TOTAL = 3; // 사이트 추가 업로드 포함 전체 (파트·날짜당) — 저장공간 절약
const photoStmt = {
  add: P("INSERT INTO tbm_photos (center, date, zone, data, createdAt) VALUES (?, ?, ?, ?, ?)"),
  count: P("SELECT COUNT(*) AS c FROM tbm_photos WHERE center = ? AND date = ? AND zone = ?"),
  listZone: P("SELECT id, data, createdAt FROM tbm_photos WHERE center = ? AND date = ? AND zone = ? ORDER BY id"),
  listDate: P("SELECT id, zone, data, createdAt FROM tbm_photos WHERE center = ? AND date = ? ORDER BY zone, id"),
  countMonth: P("SELECT date, zone, COUNT(*) AS c FROM tbm_photos WHERE center = ? AND date LIKE ? GROUP BY date, zone"),
  del: P("DELETE FROM tbm_photos WHERE id = ? AND center = ? AND date = ? AND zone = ?"),
};
app.get("/api/tbm-m/photos", requireDevice, async (req, res) => {
  res.json(await photoStmt.listZone.all(req.dev.center, todayKST(), req.dev.zone));
});
app.post("/api/tbm-m/photo", requireDevice, async (req, res) => {
  const data = String((req.body || {}).data || "");
  if (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(data)) return res.status(400).json({ ok: false, error: "사진 형식이 올바르지 않습니다." });
  if (data.length > 700000) return res.status(400).json({ ok: false, error: "사진 용량이 너무 큽니다." });
  const { center, zone } = req.dev;
  const date = todayKST();
  if ((await photoStmt.count.get(center, date, zone)).c >= TBM_MAX_PHOTOS) {
    return res.status(400).json({ ok: false, error: "사진은 " + TBM_MAX_PHOTOS + "장까지 올릴 수 있습니다." });
  }
  await photoStmt.add.run(center, date, zone, data, new Date().toISOString());
  res.json({ ok: true });
});
app.delete("/api/tbm-m/photo/:id", requireDevice, async (req, res) => {
  await photoStmt.del.run(parseInt(req.params.id, 10) || 0, req.dev.center, todayKST(), req.dev.zone);
  res.json({ ok: true });
});
app.get("/api/tbm-photos/:center", requireAuth, async (req, res) => {
  if (!(await checkOffdayAccess(req, res, req.params.center))) return;
  const date = String(req.query.date || "");
  const month = String(req.query.month || "");
  if (DATE_RE.test(date)) return res.json(await photoStmt.listDate.all(req.params.center, date));
  if (MONTH_RE.test(month)) return res.json(await photoStmt.countMonth.all(req.params.center, month + "-%"));
  res.status(400).json({ ok: false, error: "날짜 형식이 올바르지 않습니다." });
});

// 사이트(PC)에서 현장 사진 추가 업로드 / 삭제 — 소속 센터만, 소속사는 불가, 일반 계정은 오늘만
app.post("/api/tbm-photos/:center/:date/:zone", requireAuth, denyPartner, async (req, res) => {
  const { center, date, zone } = req.params;
  if (!(await checkOffdayAccess(req, res, center))) return;
  if (!DATE_RE.test(date)) return res.status(400).json({ ok: false, error: "날짜 형식이 올바르지 않습니다." });
  if (req.user.role !== "admin" && date !== todayKST()) return res.status(403).json({ ok: false, error: "지난 날짜 사진은 관리자만 올릴 수 있습니다." });
  if (zone !== "test" && !(await tbmZone(center, zone))) return res.status(400).json({ ok: false, error: "등록되지 않은 파트입니다." });
  const data = String((req.body || {}).data || "");
  if (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(data)) return res.status(400).json({ ok: false, error: "사진 형식이 올바르지 않습니다." });
  if (data.length > 700000) return res.status(400).json({ ok: false, error: "사진 용량이 너무 큽니다." });
  if ((await photoStmt.count.get(center, date, zone)).c >= TBM_MAX_PHOTOS_TOTAL) {
    return res.status(400).json({ ok: false, error: "파트별 사진은 하루 " + TBM_MAX_PHOTOS_TOTAL + "장까지입니다." });
  }
  await photoStmt.add.run(center, date, zone, data, new Date().toISOString());
  res.json({ ok: true });
});
app.delete("/api/tbm-photos/:center/:date/:zone/:id", requireAuth, denyPartner, async (req, res) => {
  const { center, date, zone } = req.params;
  if (!(await checkOffdayAccess(req, res, center))) return;
  if (req.user.role !== "admin" && date !== todayKST()) return res.status(403).json({ ok: false, error: "지난 날짜 사진은 관리자만 지울 수 있습니다." });
  await photoStmt.del.run(parseInt(req.params.id, 10) || 0, center, date, zone);
  res.json({ ok: true });
});

// ---------- TBM 구역(파트) 관리 ----------
app.get("/api/tbm-zones/:center", requireAuth, async (req, res) => {
  if (!(await checkOffdayAccess(req, res, req.params.center))) return;
  res.json(await tbmZones(req.params.center));
});
const zoneText = (v, n) => (typeof v === "string" ? v.trim().slice(0, n) : "");
app.post("/api/tbm-zones/:center", requireAuth, requireAdmin, async (req, res) => {
  const center = req.params.center;
  if (!(await checkOffdayAccess(req, res, center))) return;
  const name = zoneText((req.body || {}).name, 20);
  if (!name) return res.status(400).json({ ok: false, error: "파트 이름을 입력하세요." });
  const list = await tbmZones(center);
  if (list.some((z) => z.name === name)) return res.status(400).json({ ok: false, error: "같은 이름의 파트가 있습니다." });
  const k = "z" + crypto.randomBytes(4).toString("hex");
  const ord = (await zoneStmt.maxOrd.get(center)).m + 10;
  await zoneStmt.insert.run(center, k, name, zoneText(req.body.eq, 80) || "지게차 · EPT · 롤테이너", zoneText(req.body.pp, 80) || "안전모 · 안전화 · 장갑", ord);
  res.json({ ok: true, k });
});
app.put("/api/tbm-zones/:center/:k", requireAuth, requireAdmin, async (req, res) => {
  const { center, k } = req.params;
  if (!(await checkOffdayAccess(req, res, center))) return;
  const z = await zoneStmt.get.get(center, k);
  if (!z || !z.active) return res.status(404).json({ ok: false, error: "파트를 찾을 수 없습니다." });
  const name = zoneText((req.body || {}).name, 20) || z.name;
  await zoneStmt.update.run(name, zoneText(req.body.eq, 80) || z.eq, zoneText(req.body.pp, 80) || z.pp, center, k);
  res.json({ ok: true });
});
app.delete("/api/tbm-zones/:center/:k", requireAuth, requireAdmin, async (req, res) => {
  const { center, k } = req.params;
  if (!(await checkOffdayAccess(req, res, center))) return;
  await zoneStmt.deactivate.run(center, k);
  await devStmt.revokeZone.run(center, k); // 삭제한 파트의 휴대폰 등록도 해제
  res.json({ ok: true });
});

// 헬스체크
app.get("/", async (req, res) => {
  res.json({ ok: true, service: "attendance-dashboard-backend" });
});

// 조회
app.get("/api", async (req, res) => {
  const { date } = req.query;
  let row;
  if (date) {
    row = await stmt.getStateByDate.get(date);
  }
  if (!row) {
    row = await stmt.getLatestState.get();
  }
  if (!row) return res.json({});
  try {
    res.json(JSON.parse(row.json));
  } catch (e) {
    res.status(500).json({ error: "저장된 데이터를 읽는 중 오류가 발생했습니다." });
  }
});

// 저장 (업서트)
app.post("/api", async (req, res) => {
  const payload = req.body;
  if (!payload || typeof payload !== "object") {
    return res.status(400).json({ ok: false, error: "invalid JSON body" });
  }
  const workDateStr = payload.workDateStr || new Date().toISOString().slice(0, 10);
  const json = JSON.stringify(payload);
  const updatedAt = new Date().toISOString();

  await stmt.upsertState.run({ workDateStr, json, updatedAt });

  res.json({ ok: true, workDateStr, updatedAt });
});

// 지난 기록 목록 (일별 로그 카드에서 활용 가능)
app.get("/api/list", async (req, res) => {
  res.json(await stmt.listState.all());
});

(async () => {
  await initSchema();
  await seedAdmin();
  await seedFixedAdmins();
  await seedBoard();
  await ensureDefaultLinks();
  await backfillLinkOrder();
  await seedDailyConfig();
  await resetNonDongseoulDefaultZones();
  await purgeOldTbmPhotos();
  setInterval(() => purgeOldTbmPhotos().catch((e) => console.error("사진 정리 실패", e)), 12 * 3600 * 1000);
  app.listen(PORT, () => {
    console.log(`Attendance dashboard backend listening on port ${PORT}`);
  });
})().catch((e) => {
  console.error("시작 실패(DB 연결 확인):", e);
  process.exit(1);
});
