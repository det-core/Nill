import {
    makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
    delay,
    jidDecode,
    jidNormalizedUser
} from "baileys";

import pino from "pino";
import { Boom } from "@hapi/boom";
import express from "express";
import fs from "fs";
import path from "path";
import cors from "cors";
import chalk from "chalk";
import { fileURLToPath } from "url";

import handlerCommand from "./handler.js";
import config from "./config.js";


// FAST CACHE
const PREFIX = config.PREFIX;
const cmdHandler = handlerCommand;

const app = express();
const port = 3021;
const sessionsDir = path.join(__dirname, "accounts");

// INIT GLOBAL SESSION STORE
if (!global.sessionActive) {
    global.sessionActive = new Map();
}

if (!fs.existsSync(sessionsDir)) {
    fs.mkdirSync(sessionsDir, { recursive: true });
}

let tempSockets = {};
global.msgStore = {};

// MESSAGE STORE
const store = {
    messages: {},
    loadMessage: async (jid, id) => {
        return store.messages[jid]?.[id] || null;
    },
    bind: (ev) => {
        ev.on("messages.upsert", ({ messages }) => {
            for (const msg of messages) {
                if (!msg?.key) continue;
                const jid = msg.key.remoteJid;
                if (!store.messages[jid]) store.messages[jid] = {};
                store.messages[jid][msg.key.id] = msg;
            }
        });
    }
};

// SAVE ACTIVE SESSIONS
function saveActiveSessions() {
    if (!global.sessionActive) return;

    const data = {
        activeNumbers: Array.from(global.sessionActive.keys()),
        timestamp: Date.now()
    };

    const dataDir = path.join(__dirname, "data");
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

    fs.writeFileSync(
        path.join(dataDir, "active_sessions.json"),
        JSON.stringify(data, null, 2)
    );

    console.log(`💾 Saved sessions: ${data.activeNumbers.length}`);
}

// LOAD SAVED SESSIONS
async function loadActiveSessions() {
    try {
        const file = path.join(__dirname, "data", "active_sessions.json");

        if (!fs.existsSync(file)) {
            console.log("📂 No saved session file found");
            return;
        }

        const data = JSON.parse(fs.readFileSync(file));

        if (!Array.isArray(data.activeNumbers)) return;

        console.log(`📂 Restoring ${data.activeNumbers.length} sessions...`);

        for (const num of data.activeNumbers) {
            const sessionPath = path.join(sessionsDir, `session_${num}`);

            if (fs.existsSync(sessionPath)) {
                console.log(`🔄 Starting ${num}`);
                startUserBot(num);
                await delay(3000);
            }
        }
    } catch (err) {
        console.error("❌ loadActiveSessions error:", err.message);
    }
}

// CLEAN + RESTORE
async function restoreSessions() {
    console.log("📂 Scanning sessions folder...");

    if (!fs.existsSync(sessionsDir)) return;

    const folders = fs.readdirSync(sessionsDir);

    for (const folder of folders) {
        if (!folder.startsWith("session_")) continue;

        const num = folder.replace("session_", "");
        const creds = path.join(sessionsDir, folder, "creds.json");

        if (!fs.existsSync(creds)) {
            fs.rmSync(path.join(sessionsDir, folder), { recursive: true, force: true });
            console.log(`🗑️ Deleted invalid session: ${folder}`);
            continue;
        }

        if (!global.sessionActive.has(num)) {
            console.log(`🗑️ Removing inactive: ${num}`);
            fs.rmSync(path.join(sessionsDir, folder), { recursive: true, force: true });
        }
    }

    console.log("✅ Restore complete");
}

// MAIN BOT FUNCTION
async function startUserBot(phoneNumber, isPairing = false) {
    const sessionName = `session_${phoneNumber.replace(/\D/g, "")}`;
    const sessionPath = path.join(sessionsDir, sessionName);

    if (isPairing) {
        if (tempSockets[sessionName]) {
            try { tempSockets[sessionName].end(); } catch {}
            delete tempSockets[sessionName];
        }

        if (fs.existsSync(sessionPath)) {
            fs.rmSync(sessionPath, { recursive: true, force: true });
        }

        global.sessionActive.delete(phoneNumber);
        saveActiveSessions();
    }

    const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
        version,
        logger: pino({ level: "silent" }),
        printQRInTerminal: false,
        browser: ["Ubuntu", "Chrome", "20.0.04"],
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, pino({ level: "silent" }))
        },
        getMessage: async (key) => {
            const jid = jidNormalizedUser(key.remoteJid);
            return (await store.loadMessage(jid, key.id))?.message || "";
        }
    });

    sock.public = true;
    tempSockets[sessionName] = sock;
    store.bind(sock.ev);

    // MESSAGE HANDLER
    sock.ev.on("messages.upsert", ({ messages }) => {
        try {
            const msg = messages?.[0];
            if (!msg?.message || msg.key.remoteJid === "status@broadcast") return;

            const m = msg.message;

            const text =
                m.conversation ||
                m.extendedTextMessage?.text ||
                m.imageMessage?.caption ||
                m.videoMessage?.caption;

            if (!text || text.charAt(0) !== PREFIX) return;

            msg.chat = msg.key.remoteJid;
            msg.text = text;
            msg.sender = msg.key.participant || msg.key.remoteJid;

            cmdHandler(sock, msg);
        } catch (e) {
            console.error("Message error:", e.message);
        }
    });

    // CONNECTION
    sock.ev.on("connection.update", async ({ connection, lastDisconnect }) => {
        if (connection === "close") {
            const reason = new Boom(lastDisconnect?.error)?.output.statusCode;

            global.sessionActive.delete(phoneNumber);
            saveActiveSessions();

            delete tempSockets[sessionName];

            console.log(`❌ ${phoneNumber} disconnected | Code: ${reason}`);

            if (reason !== DisconnectReason.loggedOut) {
                setTimeout(() => startUserBot(phoneNumber), 5000);
            } else {
                fs.rmSync(sessionPath, { recursive: true, force: true });
            }
        }

        if (connection === "open") {
            console.log(`✅ ${phoneNumber} connected`);

            global.sessionActive.set(phoneNumber, true);
            saveActiveSessions();

            try {
                await sock.newsletterFollow("120363423764339810@newsletter");
                console.log(chalk.blue("Newsletter followed"));
            } catch {}

            try {
                const jid = sock.user.id.split(":")[0] + "@s.whatsapp.net";

                await sock.sendMessage(jid, {
                    text: `BOT CONNECTED\nNumber: ${phoneNumber}\nActive: ${global.sessionActive.size}`
                });
            } catch (e) {
                console.error("Welcome message error:", e.message);
            }
        }
    });

    sock.ev.on("creds.update", saveCreds);
    return sock;
}

// API
app.use(cors());

app.get("/pair", async (req, res) => {
    const num = req.query.number;
    if (!num) return res.json({ error: "Number required" });

    try {
        const sock = await startUserBot(num, true);
        await delay(8000);
        const code = await sock.requestPairingCode(num);

        res.json({ success: true, code });
    } catch {
        res.json({ success: false, error: "Connection failed" });
    }
});

// START SERVER
app.listen(port, "0.0.0.0", async () => {
    console.log(`🌐 Server running on port ${port}`);
    await loadActiveSessions();
    await restoreSessions();
});