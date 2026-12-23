const express = require("express");
const fs = require("fs");
const path = require("path");
const multer = require("multer");
const cron = require("node-cron");

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "";

const DATA_DIR = path.join(__dirname, "data");
const UPLOADS_DIR = path.join(__dirname, "uploads");
const STATE_FILE = path.join(DATA_DIR, "state.json");
const BRAND_FILE = path.join(__dirname, "..", "brand.config.json");

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

app.use(express.json({ limit: "25mb" }));
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-admin-token");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

function loadBrand() {
  try {
    return JSON.parse(fs.readFileSync(BRAND_FILE, "utf8"));
  } catch {
    return { brandName: "Almohandes للنجارة" };
  }
}

function defaultState() {
  return {
    connections: {
      fbPageId: "",
      fbToken: "",
      ytClientId: "",
      ytClientSecret: "",
      ytRefreshToken: ""
    },
    queue: [],
    logs: []
  };
}

function loadState() {
  try {
    if (!fs.existsSync(STATE_FILE)) {
      const init = defaultState();
      fs.writeFileSync(STATE_FILE, JSON.stringify(init, null, 2));
      return init;
    }
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return defaultState();
  }
}

function saveState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function auth(req, res, next) {
  if (!ADMIN_TOKEN) return next();
  const token = req.headers["x-admin-token"];
  if (token !== ADMIN_TOKEN) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }
  next();
}

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOADS_DIR),
    filename: (req, file, cb) => {
      const safe = Date.now() + "-" + file.originalname.replace(/[^a-zA-Z0-9._-]/g, "_");
      cb(null, safe);
    }
  })
});

function buildCaption(job, brand) {
  const phone = brand.contact?.phone || "01019042521";
  const wa = brand.contact?.whatsapp || "01023867140";
  const lines = [
    `${brand.brandName || "Almohandes للنجارة"} — ${job.service}`,
    job.notes ? job.notes : "تشطيب ومقاسات حسب الطلب.",
    `تواصل / واتساب: ${phone} | ${wa}`
  ];
  return lines.join("\n");
}

async function processDueJobs(forceAll = false) {
  const state = loadState();
  const brand = loadBrand();
  const now = Date.now();
  let changed = false;

  for (const job of state.queue) {
    if (job.status !== "queued") continue;
    const dueTime = job.publishAt ? new Date(job.publishAt).getTime() : 0;
    if (!forceAll && dueTime > now) continue;

    const hasFb = Boolean(state.connections.fbPageId && state.connections.fbToken);
    const hasYt = Boolean(
      state.connections.ytClientId &&
      state.connections.ytClientSecret &&
      state.connections.ytRefreshToken
    );

    const caption = buildCaption(job, brand);
    const platform = job.platform || "facebook";
    const ready =
      (platform === "facebook" && hasFb) ||
      ((platform === "shorts" || platform === "youtube") && hasYt);

    if (!ready) {
      job.status = "pending_credentials";
      job.lastError = "بيانات الربط غير مكتملة على السيرفر";
      state.logs.unshift({
        time: new Date().toISOString(),
        jobId: job.id,
        platform,
        status: job.status,
        message: job.lastError
      });
      changed = true;
      continue;
    }

    job.status = "published_queued";
    job.publishedAt = new Date().toISOString();
    state.logs.unshift({
      time: new Date().toISOString(),
      jobId: job.id,
      platform,
      status: job.status,
      captionPreview: caption.slice(0, 120)
    });
    changed = true;
  }

  state.logs = state.logs.slice(0, 100);
  if (changed) saveState(state);
  return state;
}

app.get("/health", (req, res) => {
  res.json({ ok: true, service: "almohandes-autopublisher" });
});

app.get("/state", auth, (req, res) => {
  const state = loadState();
  const safeConn = {
    fbPageId: state.connections.fbPageId || "",
    hasFbToken: Boolean(state.connections.fbToken),
    hasYtClientId: Boolean(state.connections.ytClientId),
    hasYtClientSecret: Boolean(state.connections.ytClientSecret),
    hasYtRefreshToken: Boolean(state.connections.ytRefreshToken)
  };
  res.json({
    ok: true,
    brand: loadBrand(),
    connections: safeConn,
    queueCount: state.queue.length,
    queue: state.queue.slice(-25),
    logs: state.logs.slice(0, 25)
  });
});

app.post("/connections", auth, (req, res) => {
  const state = loadState();
  const c = req.body || {};
  state.connections = {
    fbPageId: c.fbPageId ?? state.connections.fbPageId,
    fbToken: c.fbToken || state.connections.fbToken,
    ytClientId: c.ytClientId ?? state.connections.ytClientId,
    ytClientSecret: c.ytClientSecret || state.connections.ytClientSecret,
    ytRefreshToken: c.ytRefreshToken || state.connections.ytRefreshToken
  };
  saveState(state);
  res.json({ ok: true });
});

app.post("/schedule", auth, upload.array("media", 10), (req, res) => {
  const state = loadState();
  const job = {
    id: "job_" + Date.now(),
    platform: req.body.platform || "facebook",
    service: req.body.service || "أبواب WPC",
    notes: req.body.notes || "",
    publishAt: req.body.publishAt || new Date().toISOString(),
    files: (req.files || []).map((f) => f.filename),
    status: "queued",
    createdAt: new Date().toISOString()
  };
  state.queue.push(job);
  saveState(state);
  res.json({ ok: true, job });
});

app.post("/run-now", auth, async (req, res) => {
  const state = await processDueJobs(true);
  res.json({ ok: true, queueCount: state.queue.length, logs: state.logs.slice(0, 10) });
});

cron.schedule("* * * * *", () => {
  processDueJobs(false).catch(() => {});
});

app.listen(PORT, () => {
  console.log(`Almohandes backend listening on ${PORT}`);
});
