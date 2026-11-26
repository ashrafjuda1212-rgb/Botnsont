
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");

const {
    Client,
    Events,
    GatewayIntentBits,
    PermissionFlagsBits,
    AttachmentBuilder,
    ContainerBuilder,
    MediaGalleryBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    MessageFlags,
    StringSelectMenuBuilder,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle
} = require("discord.js");

// Optional image renderer. Install with: npm install sharp
let sharp = null;
try {
    sharp = require("sharp");
} catch {
    console.warn("[PLAYER IMAGE] sharp is not installed; using the original cover image.");
}

const {
    joinVoiceChannel,
    getVoiceConnection,
    entersState,
    VoiceConnectionStatus,
    createAudioPlayer,
    createAudioResource,
    AudioPlayerStatus,
    NoSubscriberBehavior,
    StreamType
} = require("@discordjs/voice");

/* ================= ENV ================= */

function readSettings() {
    const result = { ...process.env };
    const file = path.join(__dirname, ".env");

    if (!fs.existsSync(file)) return result;

    const lines = fs.readFileSync(file, "utf8")
        .replace(/^\uFEFF/, "")
        .split(/\r?\n/);

    for (const line of lines) {
        const match = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
        if (!match) continue;

        let value = match[2];

        if (
            (value.startsWith('"') && value.endsWith('"')) ||
            (value.startsWith("'") && value.endsWith("'"))
        ) {
            value = value.slice(1, -1);
        } else {
            value = value.replace(/\s+#.*$/, "").trim();
        }

        if (result[match[1]] === undefined) {
            result[match[1]] = value;
        }
    }

    return result;
}

const ENV = readSettings();

function numberSetting(name, fallback, min, max) {
    const value = Number(ENV[name]);

    return ENV[name] !== undefined && Number.isFinite(value)
        ? Math.min(Math.max(value, min), max)
        : fallback;
}

const CONFIG = {
    ytdlp:
        ENV.YTDLP_PATH ||
        (process.platform === "win32"
            ? path.join(__dirname, "yt-dlp.exe")
            : "/home/container/bin/yt-dlp"),

    cookies:
        ENV.COOKIES_PATH ||
        (process.platform === "win32"
            ? path.join(__dirname, "cookies.txt")
            : "/home/container/cookies.txt"),

    ffmpeg:
        ENV.FFMPEG_PATH ||
        require("@ffmpeg-installer/ffmpeg").path,

    cacheDir: path.join(__dirname, "audio-cache"),

    cacheBytes:
        numberSetting("CACHE_MB", 512, 64, 10240) *
        1024 * 1024,

    maxDuration:
        numberSetting("MAX_TRACK_MINUTES", 30, 1, 180) * 60,

    defaultVolume: Math.round(
        numberSetting("DEFAULT_VOLUME", 100, 0, 200)
    )
};

for (const [name, file] of [
    ["yt-dlp", CONFIG.ytdlp],
    ["FFmpeg", CONFIG.ffmpeg]
]) {
    try {
        fs.accessSync(
            file,
            process.platform === "win32"
                ? fs.constants.R_OK
                : fs.constants.X_OK
        );
    } catch {
        throw new Error(`${name} غير موجود أو لا يملك صلاحية التنفيذ: ${file}`);
    }
}

fs.mkdirSync(CONFIG.cacheDir, { recursive: true });

const accounts = [];

for (let i = 1; i <= 50; i++) {
    const token = ENV[`${i}TOKEN`]?.trim();
    const voiceId = ENV[`${i}VOICE`]?.trim();
    const textId = ENV[`${i}TEXT`]?.trim();

    if (!token && !voiceId && !textId) continue;

    if (!token || !voiceId || !textId) {
        throw new Error(
            `إعدادات البوت ${i} ناقصة: ${i}TOKEN / ${i}VOICE / ${i}TEXT`
        );
    }

    accounts.push({ index: i, token, voiceId, textId });
}

if (!accounts.length) {
    throw new Error("أضف 1TOKEN و 1VOICE و 1TEXT إلى ملف .env");
}

if (new Set(accounts.map(a => a.token)).size !== accounts.length) {
    throw new Error("يوجد توكن مكرر لأكثر من بوت.");
}

/* ================= HELPERS ================= */

function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
}

function short(value, max = 180) {
    return Array.from(String(value ?? "")).slice(0, max).join("");
}

function digits(value) {
    return String(value)
        .replace(/[٠-٩]/g, c => String(c.charCodeAt(0) - 0x0660))
        .replace(/[۰-۹]/g, c => String(c.charCodeAt(0) - 0x06f0));
}

function formatTime(value) {
    const seconds = Math.max(0, Math.floor(value || 0));
    const minutes = Math.floor(seconds / 60);
    const remainder = String(seconds % 60).padStart(2, "0");

    return `${minutes}:${remainder}`;
}

function validURL(value) {
    try {
        return ["https:", "http:"].includes(new URL(value).protocol);
    } catch {
        return false;
    }
}

function parseCommand(content) {
    const text = digits(content).trim();

    if (/^-?(?:فلاتر|filters)$/i.test(text)) {
        return { type: "filters" };
    }

    if (/^(?:ج|history)$/i.test(text)) {
        return { type: "history" };
    }

    const filter = text.match(
        /^(?:فلتر|filter)\s+(normal|smooth|bass|nightcore|custom)$/i
    );

    if (filter) {
        return { type: "filter", value: filter[1].toLowerCase() };
    }

    const bass = text.match(/^bass\s+(\S+)$/i);
    if (bass) return { type: "bass", value: bass[1] };

    const hall = text.match(/^hall\s+(\S+)\s+(\S+)$/i);
    if (hall) return { type: "hall", delay: hall[1], decay: hall[2] };

    const night = text.match(/^night\s+(\S+)$/i);
    if (night) return { type: "night", value: night[1] };

    const volume = text.match(/^(?:v|ص)\s*(\d{1,3})$/i);
    if (volume) return { type: "volume", value: Number(volume[1]) };

    const play = text.match(/^(?:p|ش)(?:\s+([\s\S]+))?$/i);

    if (play) {
        return {
            type: "play",
            query: play[1]?.trim() || ""
        };
    }

    if (/^(?:s|س)$/i.test(text)) return { type: "stop" };

    if (/^(?:ت|تكرار)$/.test(text)) return { type: "loop" };

    if (text === "وقف") return { type: "pause" };
    if (text === "كمل") return { type: "resume" };

    const seek = text.match(/^(قدم|رجع)(?:\s+(\d+))?$/);

    if (seek) {
        return {
            type: "seek",
            seconds: Number(seek[2] || 10),
            direction: seek[1] === "قدم" ? 1 : -1
        };
    }

    return null;
}

/* ================= DOWNLOAD CACHE ================= */

const bots = [];
const pendingDownloads = new Map();

let downloadQueue = Promise.resolve();
let shuttingDown = false;

function cacheKey(target) {
    return crypto.createHash("sha256")
        .update(target)
        .digest("hex")
        .slice(0, 32);
}

function cleanCache() {
    const activeFiles = new Set(
        bots.map(bot => bot.track?.file).filter(Boolean)
    );

    const entries = [];

    for (const name of fs.readdirSync(CONFIG.cacheDir)) {
        if (!name.endsWith(".audio")) continue;

        const file = path.join(CONFIG.cacheDir, name);

        try {
            const stat = fs.statSync(file);

            entries.push({
                file,
                size: stat.size,
                accessed: stat.mtimeMs
            });
        } catch {}
    }

    let total = entries.reduce((sum, entry) => sum + entry.size, 0);

    entries.sort((a, b) => a.accessed - b.accessed);

    for (const entry of entries) {
        if (total <= CONFIG.cacheBytes) break;
        if (activeFiles.has(entry.file)) continue;

        try {
            fs.unlinkSync(entry.file);

            const metadataFile = entry.file + ".json";

            if (fs.existsSync(metadataFile)) {
                fs.unlinkSync(metadataFile);
            }

            total -= entry.size;
        } catch {}
    }
}

function runDownload(target, file) {
    return new Promise((resolve, reject) => {
        const args = [
            "--ignore-config",
            "--no-playlist",
            "--playlist-items", "1",
            "--no-warnings",
            "--no-progress",
            "--js-runtimes", "node",
            "--socket-timeout", "20",
            "--retries", "2",
            "--match-filter",
            `!is_live & duration <= ${CONFIG.maxDuration}`,
            "-f",
            "bestaudio[acodec=opus]/bestaudio/best",
            "-o", file,
            "--dump-json",
            "--no-simulate",
            "--max-filesize", String(CONFIG.cacheBytes)
        ];

        if (
            fs.existsSync(CONFIG.cookies) &&
            /youtube\.com|youtu\.be|^ytsearch/i.test(target)
        ) {
            args.push("--cookies", CONFIG.cookies);
        }

        args.push("--", target);

        const process = spawn(CONFIG.ytdlp, args);

        let stdout = "";
        let stderr = "";
        let finished = false;

        const timer = setTimeout(() => {
            process.kill("SIGKILL");
            finish(new Error("انتهت مهلة تنزيل المقطع، حاول بمقطع آخر."));
        }, 180000);

        function finish(error, value) {
            if (finished) return;

            finished = true;
            clearTimeout(timer);

            if (error) reject(error);
            else resolve(value);
        }

        process.stdout.on("data", chunk => {
            stdout += chunk.toString();

            if (stdout.length > 20 * 1024 * 1024) {
                process.kill("SIGKILL");
                finish(new Error("بيانات المصدر أكبر من الحد."));
            }
        });

        process.stderr.on("data", chunk => {
            stderr = (stderr + chunk.toString()).slice(-5000);
        });

        process.on("error", error => finish(error));

        process.on("close", code => {
            if (finished) return;

            try {
                if (code !== 0) {
                    console.warn("[DOWNLOAD]", stderr);
                    throw new Error("تعذر تنزيل المقطع من المصدر.");
                }

                const lines = stdout.trim().split(/\r?\n/);
                let info = null;

                for (const line of lines) {
                    try {
                        const item = JSON.parse(line);
                        if (item?.title) info = item;
                    } catch {}
                }

                if (
                    !info ||
                    !fs.existsSync(file) ||
                    fs.statSync(file).size === 0
                ) {
                    throw new Error(
                        "لم يتم تنزيل ملف صالح. قد يتجاوز المقطع حد المدة أو الحجم."
                    );
                }

                if (fs.statSync(file).size > CONFIG.cacheBytes) {
                    fs.unlinkSync(file);
                    throw new Error("المقطع أكبر من حد التخزين.");
                }

                const selected = info.requested_downloads?.[0] || info;

                const thumbnailCandidates = [
                    ...(Array.isArray(info.thumbnails) ? info.thumbnails : []),
                    ...(validURL(info.thumbnail) ? [{ url: info.thumbnail }] : [])
                ].filter(item => validURL(item?.url));

                const thumbnailRank = item => {
                    const area = (Number(item.width) || 0) * (Number(item.height) || 0);
                    const url = String(item.url).toLowerCase();
                    const namedQuality = /maxres|\b4k\b/.test(url) ? 5
                        : /sddefault/.test(url) ? 4
                            : /hqdefault/.test(url) ? 3
                                : /mqdefault/.test(url) ? 2
                                    : /default/.test(url) ? 1 : 0;

                    return area + namedQuality * 1000000;
                };

                const thumbnail = thumbnailCandidates
                    .sort((a, b) => thumbnailRank(b) - thumbnailRank(a))[0]?.url || null;

                finish(null, {
                    file,
                    title: info.title || "مقطع",
                    artist:
                        info.artist ||
                        info.uploader ||
                        info.channel ||
                        "Unknown Artist",
                    url: info.webpage_url || "",
                    duration: Number(info.duration) || 0,
                    codec: selected.acodec || info.acodec || "",
                    thumbnail
                });

            } catch (error) {
                finish(error);
            }
        });
    });
}

async function loadTarget(target) {
    const file = path.join(
        CONFIG.cacheDir,
        cacheKey(target) + ".audio"
    );

    const metadataFile = file + ".json";

    if (fs.existsSync(file) && fs.existsSync(metadataFile)) {
        try {
            const saved = JSON.parse(
                fs.readFileSync(metadataFile, "utf8")
            );

            if (fs.statSync(file).size > 0 && saved.title) {
                const now = new Date();
                fs.utimesSync(file, now, now);

                return { ...saved, file };
            }
        } catch {}
    }

    for (const suffix of ["", ".part", ".ytdl"]) {
        try {
            fs.unlinkSync(file + suffix);
        } catch {}
    }

    const result = await runDownload(target, file);

    fs.writeFileSync(
        metadataFile,
        JSON.stringify(result),
        "utf8"
    );

    return result;
}

function cachedDownload(target) {
    if (pendingDownloads.has(target)) {
        return pendingDownloads.get(target);
    }

    const job = downloadQueue
        .catch(() => {})
        .then(() => {
            if (shuttingDown) {
                throw new Error("التطبيق قيد الإغلاق.");
            }

            return loadTarget(target);
        });

    downloadQueue = job.catch(() => {});

    pendingDownloads.set(target, job);

    job.then(
        () => pendingDownloads.delete(target),
        () => pendingDownloads.delete(target)
    );

    return job;
}

async function findTrack(query) {
    if (validURL(query)) {
        return cachedDownload(query);
    }

    try {
        return await cachedDownload(`ytsearch1:${query}`);
    } catch (error) {
        console.warn("[SEARCH FALLBACK]", error.message);
        return cachedDownload(`scsearch1:${query}`);
    }
}

/* ================= FILTERS ================= */

const FILTER_NAMES = {
    normal: "بدون فلتر — Eco",
    smooth: "Smooth Hall",
    bass: "Bass Boost",
    nightcore: "Nightcore",
    custom: "Custom — Bass + Hall"
};

function bounded(value, min, max, label) {
    const n = Number(digits(value));

    if (
        String(value).trim() === "" ||
        !Number.isFinite(n) ||
        n < min ||
        n > max
    ) {
        throw new Error(`${label}: اكتب قيمة بين ${min} و ${max}.`);
    }

    return n;
}

function defaultEffects() {
    return {
        bass: numberSetting("BASS_GAIN", 6, 0, 15),
        delay: numberSetting("HALL_DELAY", 60, 10, 250),
        decay: numberSetting("HALL_DECAY", 0.18, 0.01, 0.6),
        speed: numberSetting("NIGHTCORE_SPEED", 1.15, 1.01, 1.5)
    };
}

/* ================= BOT INSTANCE ================= */

class MusicBot {
    constructor(account) {
        this.index = account.index;
        this.token = account.token;
        this.voiceId = account.voiceId;
        this.textId = account.textId;

        this.client = new Client({
            intents: [
                GatewayIntentBits.Guilds,
                GatewayIntentBits.GuildMessages,
                GatewayIntentBits.MessageContent,
                GatewayIntentBits.GuildVoiceStates,
                GatewayIntentBits.GuildExpressions
            ],

            sweepers: {
                messages: {
                    interval: 60,
                    lifetime: 60
                }
            }
        });

        this.player = createAudioPlayer({
            behaviors: {
                noSubscriber: NoSubscriberBehavior.Pause
            }
        });

        this.guild = null;
        this.connection = null;
        this.connectPromise = null;

        this.track = null;
        this.coverCache = { url: null, buffer: null };
        this.historyFile = path.join(__dirname, `music-history-${this.index}.json`);
        this.showHistoryMenu = false;
        this.resource = null;
        this.ffmpeg = null;
        this.message = null;

        this.session = 0;
        this.generation = 0;

        this.volume = CONFIG.defaultVolume;
        this.filter = "normal";
        this.showFilterMenu = false;
        this.effects = defaultEffects();

        this.loop = false;
        this.offset = 0;

        this.busy = false;
        this.closing = false;

        this.retryTimer = null;
        this.retryDelay = 3000;

        this.lastProgress = 0;
        this.lastProgressAt = Date.now();

        this.recoveryAttempts = 0;
        this.lastRecoveryAt = 0;

        this.renderQueue = Promise.resolve();

        this.timer = null;
        this.renderTimer = null;

        this.registerEvents();
    }

    log(...args) {
        console.log(`[BOT ${this.index}]`, ...args);
    }

    readHistory() {
        try {
            const history = JSON.parse(
                fs.readFileSync(this.historyFile, "utf8")
            );

            return Array.isArray(history)
                ? history.filter(item => item?.title && validURL(item?.url)).slice(0, 10)
                : [];
        } catch {
            return [];
        }
    }

    rememberTrack(track) {
        if (!track?.title || !validURL(track.url)) return;

        const history = this.readHistory().filter(item => item.url !== track.url);
        history.unshift({
            title: short(track.title, 250),
            artist: short(track.artist || "Unknown Artist", 100),
            url: track.url,
            thumbnail: track.thumbnail || null,
            duration: Number(track.duration) || 0
        });

        try {
            fs.writeFileSync(
                this.historyFile,
                JSON.stringify(history.slice(0, 10), null, 2),
                "utf8"
            );
        } catch (error) {
            this.log("[HISTORY WRITE]", error.message);
        }
    }

    position() {
        const position =
            this.offset +
            (this.resource?.playbackDuration || 0) / 1000 *
            (this.filter === "nightcore" ? this.effects.speed : 1);

        return this.track?.duration
            ? Math.min(position, this.track.duration)
            : position;
    }

    paused() {
        return [
            AudioPlayerStatus.Paused,
            AudioPlayerStatus.AutoPaused
        ].includes(this.player.state.status);
    }

    requireTrack() {
        if (!this.track || !this.resource) {
            throw new Error("لا يوجد مقطع يعمل حاليًا.");
        }
    }

    requireVoice(member) {
        if (member?.voice?.channelId !== this.voiceId) {
            throw new Error("ادخل الروم الصوتي الخاص بهذا البوت.");
        }
    }

    async exclusive(task) {
        if (this.busy) {
            throw new Error("انتظر انتهاء العملية الحالية.");
        }

        this.busy = true;

        try {
            return await task();
        } finally {
            this.busy = false;
        }
    }

    scheduleReconnect() {
        if (this.closing || this.retryTimer) return;

        this.retryTimer = setTimeout(async () => {
            this.retryTimer = null;

            try {
                await this.ensureVoice();
            } catch (error) {
                this.log("[VOICE RETRY]", error.message);

                // Keep retrying frequently so the bot returns to its configured room quickly.
                this.retryDelay = Math.min(this.retryDelay + 1000, 10000);

                this.scheduleReconnect();
            }
        }, this.retryDelay);
    }

    async ensureVoice() {
        if (this.closing) {
            throw new Error("البوت قيد الإغلاق.");
        }

        if (this.connectPromise) return this.connectPromise;

        this.connectPromise = (async () => {
            const channel = await this.client.channels.fetch(this.voiceId);

            if (!channel?.isVoiceBased() || !channel.guild) {
                throw new Error("معرّف الروم الصوتي غير صالح.");
            }

            this.guild = channel.guild;

            const me = await channel.guild.members.fetchMe();
            const permissions = channel.permissionsFor(me);

            if (!permissions?.has([
                PermissionFlagsBits.ViewChannel,
                PermissionFlagsBits.Connect,
                PermissionFlagsBits.Speak
            ])) {
                throw new Error(
                    "البوت يحتاج View Channel / Connect / Speak."
                );
            }

            const group = this.client.user.id;

            let connection = getVoiceConnection(
                channel.guild.id,
                group
            );

            if (
                !connection ||
                connection.state.status === VoiceConnectionStatus.Destroyed
            ) {
                connection = joinVoiceChannel({
                    channelId: channel.id,
                    guildId: channel.guild.id,
                    adapterCreator: channel.guild.voiceAdapterCreator,
                    group,
                    selfDeaf: true,
                    selfMute: false
                });

                connection.on("error", error => {
                    this.log("[VOICE]", error.message);
                    this.scheduleReconnect();
                });

                connection.on(
                    VoiceConnectionStatus.Disconnected,
                    () => this.scheduleReconnect()
                );

                connection.on(
                    VoiceConnectionStatus.Destroyed,
                    () => this.scheduleReconnect()
                );
            }

            this.connection = connection;
            connection.subscribe(this.player);

            if (
                connection.joinConfig.channelId !== this.voiceId ||
                connection.state.status === VoiceConnectionStatus.Disconnected ||
                (
                    connection.state.status === VoiceConnectionStatus.Ready &&
                    me.voice.channelId !== this.voiceId
                )
            ) {
                connection.rejoin({
                    channelId: this.voiceId,
                    selfDeaf: true,
                    selfMute: false
                });
            }

            try {
                await entersState(
                    connection,
                    VoiceConnectionStatus.Ready,
                    25000
                );
            } catch (error) {
                if (
                    connection.state.status !== VoiceConnectionStatus.Destroyed
                ) {
                    connection.destroy();
                }

                throw error;
            }

            this.retryDelay = 3000;

            return connection;
        })();

        try {
            return await this.connectPromise;
        } finally {
            this.connectPromise = null;
        }
    }

    stop(clear = true) {
        this.generation++;

        const process = this.ffmpeg;
        this.ffmpeg = null;

        this.player.stop(true);
        this.resource = null;

        try {
            process?.kill("SIGKILL");
        } catch {}

        if (clear) {
            this.track = null;
            this.offset = 0;
            this.recoveryAttempts = 0;
        }
    }

    async playAt(seconds = 0, keepPaused = false) {
        if (!this.track) {
            throw new Error("لا يوجد مقطع للتشغيل.");
        }

        await this.ensureVoice();

        if (!fs.existsSync(this.track.file)) {
            throw new Error("ملف المقطع غير موجود في التخزين المؤقت.");
        }

        this.stop(false);

        const generation = this.generation;

        this.offset = Math.max(0, seconds);

        const args = [
            "-hide_banner",
            "-loglevel", "error",
            "-nostdin",
            "-threads", "1"
        ];

        if (this.offset > 0) {
            args.push("-ss", String(this.offset));
        }

        args.push("-i", this.track.file, "-vn");

        const passthrough =
            this.volume === 100 &&
            this.filter === "normal" &&
            this.track.codec === "opus";

        if (passthrough) {
            args.push("-c:a", "copy");
        } else {
            args.push(
                "-af", this.audioFilters(),
                "-c:a", "libopus",
                "-b:a", "128k",
                "-vbr", "on",
                "-application", "audio",
                "-compression_level", "3",
                "-ar", "48000",
                "-ac", "2",
                "-threads", "1"
            );
        }

        args.push(
            "-frame_duration", "20",
            "-f", "opus",
            "pipe:1"
        );

        const ff = spawn(CONFIG.ffmpeg, args);

        this.ffmpeg = ff;

        ff.stderr.on("data", chunk => {
            const text = chunk.toString().trim();
            if (text) this.log("[FFMPEG]", text);
        });

        ff.stdout.on("error", () => {});

        ff.on("error", error => {
            this.log("[FFMPEG SPAWN]", error.message);
        });

        const resource = createAudioResource(ff.stdout, {
            inputType: StreamType.OggOpus,
            metadata: { generation }
        });

        this.resource = resource;
        this.player.play(resource);

        this.lastProgress = 0;
        this.lastProgressAt = Date.now();

        try {
            await entersState(
                this.player,
                AudioPlayerStatus.Playing,
                15000
            );

            if (generation !== this.generation) return;

            if (keepPaused) {
                this.player.pause();
            }

            this.log(
                passthrough
                    ? "[AUDIO] Opus passthrough"
                    : `[AUDIO] Opus encode / volume ${this.volume}%`
            );

        } catch {
            if (generation === this.generation) {
                this.stop(false);

                throw new Error(
                    "تعذر بدء الصوت. راجع سجل FFmpeg."
                );
            }
        }
    }

    audioFilters() {
        const chain = ["aresample=48000"];
        const e = this.effects;

        if (this.filter === "nightcore") {
            chain.push(
                `asetrate=${Math.round(48000 * e.speed)}`,
                "aresample=48000"
            );
        }

        if (["bass", "custom"].includes(this.filter)) {
            chain.push(`bass=g=${e.bass}:f=110:w=0.6`);
        }

        if (["smooth", "custom"].includes(this.filter)) {
            chain.push(`aecho=0.8:0.8:${e.delay}:${e.decay}`);
        }

        chain.push(
            `volume=${this.volume / 100}`,
            "alimiter=limit=0.95:level=false"
        );

        return chain.join(",");
    }

    async configureFilter(filter, effects = this.effects) {
        if (!Object.hasOwn(FILTER_NAMES, filter)) {
            throw new Error("فلتر غير صالح.");
        }

        const previousFilter = this.filter;
        const previousEffects = this.effects;

        const at = this.position();
        const paused = this.paused();

        this.filter = filter;
        this.effects = { ...effects };

        try {
            if (this.track) {
                await this.playAt(at, paused);
            }
        } catch (error) {
            this.filter = previousFilter;
            this.effects = previousEffects;

            if (this.track) {
                await this.playAt(at, paused).catch(err =>
                    this.log("[FILTER ROLLBACK]", err.message)
                );
            }

            throw error;
        }
    }

    settingsModal() {
        const modal = new ModalBuilder()
            .setCustomId(`music:${this.session}:settings_submit`)
            .setTitle("إعدادات الفلاتر");

        const inputs = [
            ["bass", "Bass gain: 0–15 dB", this.effects.bass],
            ["delay", "Hall delay: 10–250 ms", this.effects.delay],
            ["decay", "Hall decay: 0.01–0.60", this.effects.decay],
            ["speed", "Nightcore speed: 1.01–1.50", this.effects.speed]
        ];

        for (const [id, label, value] of inputs) {
            modal.addComponents(
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId(id)
                        .setLabel(label)
                        .setStyle(TextInputStyle.Short)
                        .setValue(String(value))
                        .setMaxLength(8)
                        .setRequired(true)
                )
            );
        }

        return modal;
    }

    async recover(reason) {
        if (this.busy || this.closing || !this.track) return;

        if (this.recoveryAttempts >= 3) {
            this.log("[RECOVERY STOP]", reason);
            this.stop();
            await this.updateMessage();
            return;
        }

        await this.exclusive(async () => {
            const at = this.position();

            this.recoveryAttempts++;
            this.lastRecoveryAt = Date.now();

            this.log(
                `[RECOVERY ${this.recoveryAttempts}/3]`,
                reason,
                `at ${formatTime(at)}`
            );

            await this.playAt(at);
            await this.updateMessage();
        });
    }

    async watchdog() {
        if (this.closing || !this.client.isReady()) return;

        const currentChannel = this.guild?.members.me?.voice.channelId;

        if (
            !this.connection ||
            this.connection.state.status !== VoiceConnectionStatus.Ready ||
            currentChannel !== this.voiceId
        ) {
            this.scheduleReconnect();
            return;
        }

        if (this.busy || !this.track || !this.resource) return;

        if (this.player.state.status === AudioPlayerStatus.Paused) {
            return;
        }

        const progress = this.resource.playbackDuration;

        if (progress > this.lastProgress) {
            this.lastProgress = progress;
            this.lastProgressAt = Date.now();

            if (
                this.lastRecoveryAt &&
                Date.now() - this.lastRecoveryAt > 60000
            ) {
                this.recoveryAttempts = 0;
                this.lastRecoveryAt = 0;
            }

            return;
        }

        if (Date.now() - this.lastProgressAt > 20000) {
            await this.recover("توقف تقدم التشغيل");
        }
    }

    emoji(name, fallback) {
        const emojiCache = this.guild?.emojis?.cache;
        const found = emojiCache?.find(
            item => item.name === name && item.available !== false
        );

        if (found) {
            return {
                id: found.id,
                name: found.name,
                animated: found.animated
            };
        }

        // Only use configured custom emoji IDs when they resolve to an available
        // emoji in this server; stale or inaccessible IDs make Discord reject the whole message.
        const configured = ENV[`EMOJI_${name.toUpperCase()}`]?.trim();
        const configuredId = configured?.match(/^<(?:a?):[^:]+:(\d+)>$/)?.[1]
            || (configured && /^\d+$/.test(configured) ? configured : null);
        const configuredEmoji = configuredId ? emojiCache?.get(configuredId) : null;

        return configuredEmoji && configuredEmoji.available !== false
            ? {
                id: configuredEmoji.id,
                name: configuredEmoji.name,
                animated: configuredEmoji.animated
            }
            : { name: fallback };
    }

    /* ================= NEW MUSIC PLAYER EMBED ================= */

    async renderPlayerCard(track) {
        if (!sharp || !track?.thumbnail || !validURL(track.thumbnail)) {
            return null;
        }

        try {
            if (this.coverCache.url !== track.thumbnail || !this.coverCache.buffer) {
                const response = await fetch(track.thumbnail, {
                    signal: AbortSignal.timeout(12000),
                    headers: { "user-agent": "Mozilla/5.0 music-player/1.0" }
                });

                if (!response.ok) {
                    throw new Error(`Cover download returned ${response.status}`);
                }

                const cover = Buffer.from(await response.arrayBuffer());
                if (!cover.length || cover.length > 12 * 1024 * 1024) {
                    throw new Error("Cover image is empty or too large.");
                }

                this.coverCache = { url: track.thumbnail, buffer: cover };
            }

            const width = 960;
            const height = 400;
            const position = Math.floor(this.position());
            const duration = track.duration || 0;
            const progress = duration > 0
                ? clamp(position / duration, 0, 1)
                : 0;
            const title = short(track.title || "Unknown track", 54);
            const artist = short(track.artist || "Unknown Artist", 44);
            const safe = value => String(value)
                .replace(/&/g, "&amp;")
                .replace(/</g, "&lt;")
                .replace(/>/g, "&gt;")
                .replace(/"/g, "&quot;")
                .replace(/'/g, "&apos;");

            const trackWidth = 840;
            const fillWidth = Math.round(trackWidth * progress);
            const svg = Buffer.from(`
                <svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
                  <defs>
                    <linearGradient id="shade" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0" stop-color="#05070b" stop-opacity=".48"/>
                      <stop offset=".55" stop-color="#05070b" stop-opacity=".34"/>
                      <stop offset="1" stop-color="#05070b" stop-opacity=".88"/>
                    </linearGradient>
                    <clipPath id="round"><rect width="${width}" height="${height}" rx="34"/></clipPath>
                  </defs>
                  <g clip-path="url(#round)">
                    <rect width="${width}" height="${height}" fill="url(#shade)"/>
                    <text x="46" y="92" fill="#ffffff" font-family="Arial, sans-serif" font-size="48" font-weight="700">${safe(title)}</text>
                    <text x="48" y="145" fill="#e2e5ea" font-family="Arial, sans-serif" font-size="30">${safe(artist)}</text>
                    <text x="48" y="216" fill="#aeb3bc" font-family="Arial, sans-serif" font-size="21">RADIO OFF</text>
                    <text x="420" y="216" fill="#aeb3bc" font-family="Arial, sans-serif" font-size="21">VOL ${this.volume}%</text>
                    <text x="690" y="216" fill="#aeb3bc" font-family="Arial, sans-serif" font-size="21">REPEAT ${this.loop ? "ON" : "OFF"}</text>
                    <rect x="48" y="270" width="${trackWidth}" height="8" rx="4" fill="#e8e9ec" fill-opacity=".45"/>
                    <rect x="48" y="270" width="${fillWidth}" height="8" rx="4" fill="#ffffff"/>
                    <circle cx="${48 + fillWidth}" cy="274" r="12" fill="#ffffff"/>
                    <text x="48" y="342" fill="#ffffff" font-family="Arial, sans-serif" font-size="25" font-weight="600">${formatTime(position)}</text>
                    <text x="858" y="342" fill="#ffffff" font-family="Arial, sans-serif" font-size="25" font-weight="600" text-anchor="end">${formatTime(duration)}</text>
                  </g>
                </svg>
            `);

            return await sharp(this.coverCache.buffer)
                .resize(width, height, { fit: "cover", position: "centre" })
                .composite([{ input: svg, blend: "over" }])
                .png()
                .toBuffer();
        } catch (error) {
            this.log("[PLAYER IMAGE]", error.message);
            return null;
        }
    }

    async payload() {
        const track = this.track;

        const isPlaying = !!track && !this.paused();

        const card = await this.renderPlayerCard(track);
        const imageURL = card
            ? "attachment://music-player.png"
            : track?.thumbnail && validURL(track.thumbnail)
                ? track.thumbnail
                : null;

        const button = (
            action,
            emojiName,
            fallback,
            active = false
        ) => new ButtonBuilder()
            .setCustomId(`music:${this.session}:${action}`)
            .setEmoji(this.emoji(emojiName, fallback))
            .setStyle(
                active
                    ? ButtonStyle.Success
                    : ButtonStyle.Secondary
            )
            .setDisabled(!track);

        const row1 = new ActionRowBuilder().addComponents(
            button("down", "volumedown", "🔉"),
            button(
                "pause",
                isPlaying ? "pause" : "play",
                isPlaying ? "⏸️" : "▶️",
                !isPlaying && !!track
            ),
            button("up", "volumeup", "🔊"),
            button("loop", "repeat", "🔁", this.loop)
        );

        const row2 = new ActionRowBuilder().addComponents(
            button("back", "rewindbutton", "⏮️"),
            button("stop", "stop133", "⏹️"),
            button("forward", "forward", "⏭️"),
            button("queue", "queue", "🎼")
        );

        const rows = [row1, row2];

        if (this.showFilterMenu) {
            rows.push(
                new ActionRowBuilder().addComponents(
                    new StringSelectMenuBuilder()
                        .setCustomId(`music:${this.session}:filter`)
                        .setPlaceholder(`الفلتر الحالي: ${FILTER_NAMES[this.filter]}`)
                        .setDisabled(!track)
                        .addOptions(
                            Object.entries(FILTER_NAMES).map(([value, label]) => ({
                                value,
                                label,
                                default: value === this.filter
                            }))
                        )
                )
            );
        }

        if (this.showHistoryMenu) {
            const history = this.readHistory();
            if (history.length) {
                rows.push(
                    new ActionRowBuilder().addComponents(
                        new StringSelectMenuBuilder()
                            .setCustomId(`music:${this.session}:history`)
                            .setPlaceholder("اختر أغنية من آخر 10 أغاني")
                            .addOptions(
                                history.map((item, index) => ({
                                    label: short(item.title, 100),
                                    description: short(item.artist || "Unknown Artist", 100),
                                    value: String(index)
                                }))
                            )
                    )
                );
            }
        }

        const playerPanel = new ContainerBuilder()
            .setAccentColor(0x252525);

        if (imageURL) {
            playerPanel.addMediaGalleryComponents(
                new MediaGalleryBuilder().addItems({
                    media: { url: imageURL },
                    description: short(track?.title || "Music player", 200)
                })
            );
        }

        playerPanel.addActionRowComponents(...rows);

        return {
            // Components V2 container groups the artwork and clickable controls in one panel.
            flags: MessageFlags.IsComponentsV2,
            components: [playerPanel],
            files: card
                ? [new AttachmentBuilder(card, { name: "music-player.png" })]
                : [],
            ...(this.message ? { attachments: [] } : {}),
            allowedMentions: {
                parse: [],
                repliedUser: false
            }
        };
    }

    updateMessage() {
        this.renderQueue = this.renderQueue
            .catch(() => {})
            .then(async () => {
                if (!this.message) return;

                try {
                    await this.message.edit(await this.payload());
                } catch (error) {
                    this.log("[MESSAGE]", error.message);

                    if (error.code === 10008) {
                        this.message = null;
                    }
                }
            });

        return this.renderQueue;
    }

    async changeVolume(value) {
        if (
            !Number.isInteger(value) ||
            value < 0 ||
            value > 200
        ) {
            throw new Error("الصوت من 0 إلى 200.");
        }

        if (value === this.volume) return;

        const previous = this.volume;
        const at = this.position();
        const paused = this.paused();

        this.volume = value;

        try {
            if (this.track) {
                await this.playAt(at, paused);
            }
        } catch (error) {
            this.volume = previous;
            throw error;
        }
    }

    /* ================= COMMANDS ================= */

    async command(message, command) {
        this.requireVoice(message.member);

        await this.exclusive(async () => {
            let response = "";

            switch (command.type) {
                case "filter":
                    await this.configureFilter(command.value);
                    this.showFilterMenu = false;
                    this.showHistoryMenu = false;
                    response = `الفلتر: ${FILTER_NAMES[this.filter]}`;
                    break;

                case "filters":
                    if (!this.track || !this.message) {
                        response = "شغّل أغنية أولًا، ثم اكتب -فلاتر لفتح القائمة.";
                    } else {
                        this.showFilterMenu = true;
                        response = "ظهرت قائمة الفلاتر في لوحة المشغّل.";
                    }
                    break;

                case "history": {
                    const history = this.readHistory();
                    if (!history.length) {
                        response = "ما فيه أغاني في السجل حتى الآن.";
                        break;
                    }

                    this.showHistoryMenu = true;
                    this.showFilterMenu = false;

                    if (!this.message) {
                        this.session++;
                        this.message = await message.reply(await this.payload());
                        return;
                    }

                    break;
                }

                case "bass":
                    await this.configureFilter("bass", {
                        ...this.effects,
                        bass: bounded(command.value, 0, 15, "Bass")
                    });
                    response = `Bass Boost: ${this.effects.bass} dB`;
                    break;

                case "hall":
                    await this.configureFilter("smooth", {
                        ...this.effects,
                        delay: bounded(command.delay, 10, 250, "Hall delay"),
                        decay: bounded(command.decay, 0.01, 0.6, "Hall decay")
                    });
                    response = "تم تعديل Smooth Hall وتفعيله.";
                    break;

                case "night":
                    await this.configureFilter("nightcore", {
                        ...this.effects,
                        speed: bounded(command.value, 1.01, 1.5, "Nightcore")
                    });
                    response = `Nightcore: ${this.effects.speed}x`;
                    break;

                case "play": {
                    if (!command.query) {
                        throw new Error(
                            "استخدم ش اسم الأغنية أو p اسم الأغنية."
                        );
                    }

                    await message.channel.sendTyping();

                    const loaded = await findTrack(command.query);

                    const track = {
                        ...loaded,
                        requester: message.member.displayName
                    };

                    const oldMessage = this.message;

                    this.message = null;
                    this.session++;

                    if (oldMessage) {
                        await oldMessage.edit({
                            components: []
                        }).catch(() => {});
                    }

                    this.stop();

                    this.track = track;
                    this.showFilterMenu = false;
                    this.showHistoryMenu = false;
                    this.coverCache = { url: null, buffer: null };

                    await this.playAt(0);
                    this.rememberTrack(track);

                    this.message = await message.reply(
                        await this.payload()
                    );

                    cleanCache();

                    return;
                }

                case "volume":
                    await this.changeVolume(command.value);
                    response = `الصوت: ${this.volume}%.`;
                    break;

                case "stop":
                    this.stop();
                    response = "تم إيقاف الأغنية.";
                    break;

                case "loop":
                    this.loop = !this.loop;
                    response = `التكرار ${this.loop ? "مفعّل" : "متوقف"}.`;
                    break;

                case "pause":
                    this.requireTrack();
                    this.player.pause();
                    response = "تم إيقاف الأغنية مؤقتًا.";
                    break;

                case "resume":
                    this.requireTrack();
                    this.player.unpause();
                    this.lastProgressAt = Date.now();
                    response = "تم استئناف الأغنية.";
                    break;

                case "seek": {
                    this.requireTrack();

                    if (
                        !Number.isSafeInteger(command.seconds) ||
                        command.seconds <= 0
                    ) {
                        throw new Error("اكتب عدد ثوانٍ صحيح.");
                    }

                    const end = this.track.duration
                        ? Math.max(0, this.track.duration - 1)
                        : Number.MAX_SAFE_INTEGER;

                    const at = clamp(
                        this.position() +
                        command.direction * command.seconds,
                        0,
                        end
                    );

                    await this.playAt(at, this.paused());

                    response = "تم تغيير موضع الأغنية.";
                    break;
                }
            }

            await this.updateMessage();

            if (response) {
                await message.reply({
                    content: response,
                    allowedMentions: {
                        parse: [],
                        repliedUser: false
                    }
                });
            }
        });
    }

    /* ================= EVENTS ================= */

    registerEvents() {
        this.client.once(Events.ClientReady, async ready => {
            this.log("[ONLINE]", ready.user.tag);

            try {
                await this.ensureVoice();
                await this.guild.emojis.fetch().catch(() => {});
            } catch (error) {
                this.log("[INITIAL VOICE]", error.message);
                this.scheduleReconnect();
            }

            this.timer = setInterval(() => {
                void this.watchdog().catch(error => {
                    this.log("[WATCHDOG]", error.message);
                });
            }, 10000);

            // تحديث شريط تقدم الأغنية كل 10 ثوانٍ.
            this.renderTimer = setInterval(() => {
                if (this.track && !this.closing) {
                    void this.updateMessage().catch(error => {
                        this.log("[RENDER]", error.message);
                    });
                }
            }, 10000);
        });

        this.client.on(
            Events.VoiceStateUpdate,
            (oldState, newState) => {
                if (
                    newState.id === this.client.user?.id &&
                    newState.guild.id === this.guild?.id &&
                    newState.channelId !== this.voiceId
                ) {
                    this.scheduleReconnect();
                }
            }
        );

        this.client.on(Events.MessageCreate, async message => {
            if (
                message.author.bot ||
                !message.guild ||
                message.guild.id !== this.guild?.id ||
                message.channel.id !== this.textId
            ) {
                return;
            }

            const command = parseCommand(message.content);
            if (!command) return;

            if (message.member?.voice?.channelId !== this.voiceId) {
                return;
            }

            try {
                await this.command(message, command);
            } catch (error) {
                this.log("[COMMAND]", error.message);

                await message.reply({
                    content: `تعذر التنفيذ: ${short(error.message, 240)}`,
                    allowedMentions: {
                        parse: [],
                        repliedUser: false
                    }
                }).catch(() => {});
            }
        });

        this.client.on(Events.InteractionCreate, async interaction => {
            if (
                !(
                    interaction.isButton() ||
                    interaction.isStringSelectMenu() ||
                    interaction.isModalSubmit()
                )
            ) {
                return;
            }

            if (!interaction.customId.startsWith("music:")) return;

            try {
                const [, session, action] = interaction.customId.split(":");

                if (
                    !interaction.guild ||
                    interaction.channelId !== this.textId ||
                    Number(session) !== this.session ||
                    (
                        !interaction.isModalSubmit() &&
                        interaction.message.id !== this.message?.id
                    )
                ) {
                    throw new Error("استخدم لوحة التشغيل الحالية.");
                }

                const member = await interaction.guild.members.fetch(
                    interaction.user.id
                );

                this.requireVoice(member);

                if (interaction.isButton() && !this.track) {
                    await interaction.reply({
                        content: "لا توجد أغنية تعمل حاليًا.",
                        flags: MessageFlags.Ephemeral
                    });
                    return;
                }

                if (
                    interaction.isButton() &&
                    action === "settings"
                ) {
                    await interaction.showModal(this.settingsModal());
                    return;
                }

                await interaction.deferReply({
                    flags: MessageFlags.Ephemeral
                });

                await this.exclusive(async () => {
                    let response = "تم تحديث الإعدادات.";

                    if (
                        interaction.isModalSubmit() &&
                        action === "settings_submit"
                    ) {
                        const get = id =>
                            interaction.fields.getTextInputValue(id);

                        const effects = {
                            bass: bounded(get("bass"), 0, 15, "Bass"),
                            delay: bounded(get("delay"), 10, 250, "Hall delay"),
                            decay: bounded(get("decay"), 0.01, 0.6, "Hall decay"),
                            speed: bounded(get("speed"), 1.01, 1.5, "Nightcore")
                        };

                        await this.configureFilter(this.filter, effects);

                        response =
                            "تم حفظ القيم لهذه الجلسة. اختر الفلتر المطلوب من القائمة لتفعيله.";
                    }

                    else if (
                        interaction.isStringSelectMenu() &&
                        action === "history"
                    ) {
                        const selectedIndex = Number(interaction.values[0]);
                        const selectedTrack = this.readHistory()[selectedIndex];

                        if (!selectedTrack) {
                            throw new Error("لم أعد أجد هذه الأغنية في السجل.");
                        }

                        const loaded = await findTrack(selectedTrack.url);
                        const track = {
                            ...loaded,
                            requester: member.displayName
                        };

                        this.session++;
                        this.message = interaction.message;
                        this.showHistoryMenu = false;
                        this.showFilterMenu = false;
                        this.stop();
                        this.track = track;
                        this.coverCache = { url: null, buffer: null };
                        await this.playAt(0);
                        this.rememberTrack(track);

                        response = `يعمل الآن: ${short(track.title, 160)}`;
                    }

                    else if (
                        interaction.isStringSelectMenu() &&
                        action === "filter"
                    ) {
                        await this.configureFilter(interaction.values[0]);
                        this.showFilterMenu = false;

                        response = `الفلتر: ${FILTER_NAMES[this.filter]}`;
                    }

                    else if (interaction.isButton()) {
                        this.requireTrack();

                        if (action === "pause") {
                            if (this.paused()) {
                                this.player.unpause();
                                this.lastProgressAt = Date.now();
                                response = "تم الاستئناف.";
                            } else {
                                this.player.pause();
                                response = "تم إيقاف الأغنية مؤقتًا.";
                            }
                        }

                        else if (
                            action === "up" ||
                            action === "down"
                        ) {
                            await this.changeVolume(
                                clamp(
                                    this.volume +
                                    (action === "up" ? 10 : -10),
                                    0,
                                    200
                                )
                            );

                            response = `الصوت: ${this.volume}%.`;
                        }

                        else if (action === "loop") {
                            this.loop = !this.loop;

                            response = `التكرار ${
                                this.loop ? "مفعّل" : "متوقف"
                            }.`;
                        }

                        else if (action === "stop") {
                            this.stop();

                            response = "تم إيقاف الأغنية.";
                        }

                        else if (action === "queue") {
                            response = "لا توجد أغانٍ أخرى في قائمة الانتظار.";
                        }

                        else if (
                            action === "back" ||
                            action === "forward"
                        ) {
                            const current = this.position();

                            const end = this.track.duration
                                ? Math.max(0, this.track.duration - 1)
                                : Number.MAX_SAFE_INTEGER;

                            const target = clamp(
                                current +
                                (action === "forward" ? 10 : -10),
                                0,
                                end
                            );

                            await this.playAt(target, this.paused());

                            response = action === "forward"
                                ? "تم التقديم 10 ثوانٍ."
                                : "تم الرجوع 10 ثوانٍ.";
                        }

                        else {
                            throw new Error("عنصر تحكم غير معروف.");
                        }
                    }

                    else {
                        throw new Error("نوع تفاعل غير صالح.");
                    }

                    await this.updateMessage();

                    await interaction.editReply(response);
                });

            } catch (error) {
                this.log("[INTERACTION]", error.message);

                const content = `تعذر التنفيذ: ${short(error.message, 240)}`;

                if (interaction.deferred || interaction.replied) {
                    await interaction.editReply(content).catch(() => {});
                } else {
                    await interaction.reply({
                        content,
                        flags: MessageFlags.Ephemeral
                    }).catch(() => {});
                }
            }
        });

        this.player.on(AudioPlayerStatus.Idle, oldState => {
            const generation =
                oldState.resource?.metadata?.generation;

            if (
                generation !== this.generation ||
                !this.track ||
                this.busy ||
                this.closing
            ) {
                return;
            }

            const at = this.position();

            const endedNormally = this.track.duration > 0
                ? at >= Math.max(0, this.track.duration - 2)
                : at > 2;

            if (!endedNormally) {
                void this.recover("انتهى تدفق الصوت مبكرًا")
                    .catch(error => {
                        this.log("[RECOVERY]", error.message);
                    });

                return;
            }

            void this.exclusive(async () => {
                if (this.loop) {
                    this.recoveryAttempts = 0;
                    await this.playAt(0);
                } else {
                    this.stop();
                }

                await this.updateMessage();

            }).catch(error => {
                this.log("[TRACK END]", error.message);
            });
        });

        this.player.on("error", error => {
            this.log("[PLAYER]", error.message);

            if (
                error.resource?.metadata?.generation !==
                this.generation
            ) {
                return;
            }

            void this.recover("خطأ في مشغل الصوت")
                .catch(err => {
                    this.log("[RECOVERY]", err.message);
                });
        });

        this.client.on(Events.Error, error => {
            this.log("[CLIENT]", error.message);
        });

        this.client.on(Events.ShardError, error => {
            this.log("[SHARD]", error.message);
        });
    }

    async start() {
        await this.client.login(this.token);
    }

    close() {
        this.closing = true;

        clearTimeout(this.retryTimer);
        clearInterval(this.timer);
        clearInterval(this.renderTimer);

        this.stop();

        try {
            this.connection?.destroy();
        } catch {}

        this.client.destroy();
    }
}

/* ================= LAUNCH ================= */

for (const account of accounts) {
    const bot = new MusicBot(account);

    bots.push(bot);

    bot.start().catch(error => {
        bot.log("[LOGIN FAILED]", error.message);
        bot.close();
    });
}

/* ================= SHUTDOWN ================= */

function shutdown() {
    if (shuttingDown) return;

    shuttingDown = true;

    for (const bot of bots) {
        bot.close();
    }

    process.exit(0);
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

process.on("unhandledRejection", error => {
    console.error("[UNHANDLED REJECTION]", error);
});
