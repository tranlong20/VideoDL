'use strict';

let m3u8_url = "";
let vdhSubdir = "";
let vdhNamingMode = "smart";
let vdhDomainRulesText = "";
let vdhPreferOriginalAudio = true;
let vdhThrottleYoutube = true;

function vdhNormalizeSubdir(raw) {
    if (!raw || typeof raw !== "string") {
        return "";
    }
    const parts = raw.replace(/\\/g, "/").split("/");
    const clean = [];
    for (const p of parts) {
        const s = sanitizeFilename(p);
        if (s && s !== "." && s !== "..") {
            clean.push(s);
        }
    }
    return clean.length > 0 ? clean.join("/") + "/" : "";
}

function vdhGetTargetSubdir(pageUrl) {
    if (vdhDomainRulesText && pageUrl) {
        const domain = extractDomain(pageUrl);
        const lines = vdhDomainRulesText.split(/\r?\n/);
        for (const line of lines) {
            const eq = line.indexOf("=");
            if (eq === -1) {
                continue;
            }
            const ruleDomain = line.substring(0, eq).trim().toLowerCase();
            const ruleDir = vdhNormalizeSubdir(line.substring(eq + 1).trim());
            if (ruleDomain && ruleDir && domain.includes(ruleDomain)) {
                return ruleDir;
            }
        }
    }
    return vdhNormalizeSubdir(vdhSubdir);
}

async function getCurrentTab() {
    if (typeof location !== "undefined" && location.search) {
        const params = new URLSearchParams(location.search);
        const rawId = params.get("tabId");
        if (rawId) {
            const parsedId = parseInt(rawId, 10);
            if (!isNaN(parsedId)) {
                try {
                    const tab = await chrome.tabs.get(parsedId);
                    if (tab) {
                        return tab;
                    }
                } catch (_e) {
                    // fall back to active tab
                }
            }
        }
    }
    const queryOptions = { active: true, lastFocusedWindow: true };
    const [tab] = await chrome.tabs.query(queryOptions);
    return tab;
}

const saveSettings = (showMsg = true) => {
    const settings = {};
    settings['lang'] = $('select#lang').val();
    settings['m3u8'] = m3u8_url;
    settings['dark'] = $('input#dark').is(':checked');
    vdhSubdir = vdhNormalizeSubdir($('input#vdh-subdir').val());
    vdhNamingMode = $('select#vdh-naming-mode').val() || "smart";
    vdhDomainRulesText = $('textarea#vdh-domain-rules').val() || "";
    vdhPreferOriginalAudio = $('input#vdh-prefer-original').is(':checked');
    vdhThrottleYoutube = $('input#vdh-throttle-youtube').is(':checked');
    settings['subdir'] = vdhSubdir;
    settings['namingMode'] = vdhNamingMode;
    settings['domainRules'] = vdhDomainRulesText;
    settings['preferOriginalAudio'] = vdhPreferOriginalAudio;
    settings['throttleYoutube'] = vdhThrottleYoutube;
    chrome.storage.sync.set({
        video_downloader_settings: settings
    }, function() {
        if (showMsg) {
            vdhToast(get_text('alert_save', 'Settings saved!'));
        }
    });
};

let vdhPageTitle = "";
let vdhPagePoster = "";
let vdhPageDuration = 0;
let vdhPageVideoRect = null;
let vdhActiveTab = null;
const vdhMediaMap = new Map();
const vdhChildPlaylistUrls = new Set();
const vdhChildPlaylistPaths = new Set();
const vdhHeadProbed = new Set();
const vdhHlsPeeked = new Set();
let vdhActiveHlsAbort = null;
let vdhEditingUrl = "";
let vdhCaptureInFlight = false;
let vdhHoverTimer = null;
let vdhHoverAbort = null;

function vdhEscapeHtml(s) {
    return String(s)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function vdhFormatBytes(bytes) {
    if (!bytes || typeof bytes !== "number" || bytes <= 0) {
        return "";
    }
    const units = ["B", "KB", "MB", "GB"];
    let val = bytes;
    let idx = 0;
    while (val >= 1024 && idx < units.length - 1) {
        val /= 1024;
        idx++;
    }
    return (idx < 2 ? Math.round(val) : val.toFixed(1)) + units[idx];
}

function vdhFormatDuration(seconds) {
    if (!seconds || typeof seconds !== "number" || !isFinite(seconds) || seconds <= 0) {
        return "";
    }
    const total = Math.round(seconds);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n) => (n < 10 ? "0" + n : String(n));
    return h > 0 ? pad(h) + ":" + pad(m) + ":" + pad(s) : pad(m) + ":" + pad(s);
}

function vdhUrlPathKey(url) {
    try {
        const u = new URL(url);
        return u.origin + u.pathname;
    } catch (_e) {
        return String(url || "").split(/[?#]/)[0];
    }
}

function vdhIsDownloadable(url) {
    if (typeof url !== "string") {
        return false;
    }
    return isDownloadableMediaUrl(url);
}

function vdhIsHlsUrl(url, item) {
    if (item && item.ext === "m3u8") {
        return true;
    }
    return typeof url === "string" && /\.m3u8([?#]|$)/i.test(url);
}

function vdhToast(msg) {
    const t = $("#vdh-toast");
    if (!msg || t.length === 0) {
        return;
    }
    t.text(msg).stop(true, true).fadeIn(120).delay(1500).fadeOut(450);
}

function vdhCopy(text) {
    if (!text) {
        return;
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function() {
            vdhToast(get_text("copied", "Copied!"));
        }, function() {
            vdhToast(get_text("copy_failed", "Copy failed"));
        });
    } else {
        vdhToast(get_text("copy_failed", "Copy failed"));
    }
}

const GENERIC_FILENAMES = new Set([
    "master", "playlist", "index", "chunklist", "manifest", "video",
    "stream", "media", "videoplayback", "play", "get", "download", "watch", "embed", "hls", "dash",
    "2160p", "1440p", "1080p", "720p", "540p", "480p", "360p", "240p", "144p", "4k", "fhd", "hd", "sd", "uhd", "high", "medium", "low"
]);

function vdhExtractUrlBasename(url) {
    try {
        const u = new URL(url);
        const seg = decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() || "");
        if (!seg) {
            return "";
        }
        const dot = seg.lastIndexOf(".");
        const stem = dot === -1 ? seg : seg.substring(0, dot);
        const lowerStem = stem.toLowerCase();
        if (!stem || GENERIC_FILENAMES.has(lowerStem)) {
            return "";
        }
        if (/^[0-9a-f_-]{18,}$/i.test(stem) || /^\d+$/.test(stem) || /^(video|audio|stream|chunklist)[-_]?\d*$/i.test(stem)) {
            return "";
        }
        return sanitizeFilename(seg);
    } catch (_e) {
        return "";
    }
}

function vdhGetDisplayFilename(item) {
    if (item.customFilename) {
        return item.customFilename;
    }
    const ext = item.ext || inferMediaExtension(item.url) || getFileExtension(item.url) || (item.type === "audio" ? "mp3" : "mp4");
    const outExt = ext === "m3u8" ? "mp4" : ext;
    const titleBase = sanitizeFilename(item.title || vdhPageTitle) || "video";

    if (vdhNamingMode === "title") {
        return titleBase + "." + outExt;
    }
    if (vdhNamingMode === "domain_title") {
        const domain = sanitizeFilename(extractDomain(vdhActiveTab && vdhActiveTab.url ? vdhActiveTab.url : item.url));
        return (domain ? domain + " - " : "") + titleBase + "." + outExt;
    }
    if (vdhNamingMode === "url") {
        try {
            const u = new URL(item.url);
            const rawSeg = sanitizeFilename(decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() || ""));
            if (rawSeg) {
                return rawSeg.indexOf(".") !== -1 ? rawSeg : rawSeg + "." + outExt;
            }
        } catch (_e) {
            // fallback below
        }
    }

    if (item.filename) {
        const cleanDisp = sanitizeFilename(item.filename);
        if (cleanDisp) {
            return cleanDisp;
        }
    }
    const fromUrl = vdhExtractUrlBasename(item.url);
    if (fromUrl) {
        return fromUrl.indexOf(".") !== -1 ? fromUrl : fromUrl + "." + ext;
    }
    return titleBase + "." + outExt;
}

function vdhDownload(url, index, extOverride, customFilename) {
    if (!url) {
        return;
    }
    if (typeof chrome !== "undefined" && chrome.downloads && chrome.downloads.download) {
        let filename = customFilename ? sanitizeFilename(customFilename) : suggestFilename(url, vdhPageTitle, typeof index === "number" ? index : -1);
        const ext = extOverride || inferMediaExtension(url) || getFileExtension(url);
        if (ext && filename.indexOf(".") === -1) {
            filename += "." + ext;
        }
        const subdir = vdhGetTargetSubdir(vdhActiveTab && vdhActiveTab.url ? vdhActiveTab.url : "");
        chrome.downloads.download({ url: url, filename: subdir + filename }, function() {
            if (chrome.runtime && chrome.runtime.lastError) {
                window.open(url, "_blank");
            }
        });
    } else {
        window.open(url, "_blank");
    }
}

function vdhNormalizeItem(entry) {
    if (!entry) {
        return null;
    }
    if (typeof entry === "string") {
        const u = entry.trim();
        if (!u) {
            return null;
        }
        const ext = inferMediaExtension(u) || getFileExtension(u);
        return {
            url: u,
            type: getMediaType(u) || "video",
            ext: ext,
            size: 0,
            duration: 0,
            filename: "",
            customFilename: "",
            poster: "",
            title: "",
            variants: null,
            selectedVariantUrl: ""
        };
    }
    if (typeof entry === "object" && typeof entry.url === "string" && entry.url.trim()) {
        const u = entry.url.trim();
        const ext = entry.ext || inferMediaExtension(u) || getFileExtension(u);
        return {
            url: u,
            type: entry.type || getMediaType(u) || "video",
            ext: ext,
            size: entry.size || 0,
            duration: entry.duration || 0,
            filename: entry.filename || "",
            customFilename: entry.customFilename || "",
            poster: entry.poster || "",
            title: entry.title || "",
            variants: entry.variants || null,
            selectedVariantUrl: entry.selectedVariantUrl || ""
        };
    }
    return null;
}

function vdhUrlDirKey(url) {
    try {
        const u = new URL(url);
        const idx = u.pathname.lastIndexOf("/");
        return u.origin + (idx >= 0 ? u.pathname.substring(0, idx + 1) : "/");
    } catch (_e) {
        return "";
    }
}

function vdhExtractQualityFromUrl(url) {
    const m = /(?:^|[/._-])(2160p|1440p|1080p|720p|540p|480p|360p|240p|144p)(?:[./_-]|$)/i.exec(url.split(/[?#]/)[0]);
    return m ? m[1].toLowerCase() : "";
}

function vdhQualityScore(label) {
    const m = /(\d{3,4})p/i.exec(label || "");
    return m ? parseInt(m[1], 10) : 0;
}

function vdhGetVisibleMediaItems() {
    const all = Array.from(vdhMediaMap.values());
    const masterDirs = new Set();
    for (const it of all) {
        if (Array.isArray(it.variants) && it.variants.length > 0) {
            masterDirs.add(vdhUrlDirKey(it.url));
        }
    }
    const seenPaths = new Set();
    const candidates = [];

    for (const item of all) {
        const isMaster = Array.isArray(item.variants) && item.variants.length > 0;
        const pathKey = vdhUrlPathKey(item.url);

        if (!isMaster) {
            if (vdhChildPlaylistUrls.has(item.url) || vdhChildPlaylistPaths.has(pathKey)) {
                continue;
            }
            const q = vdhExtractQualityFromUrl(item.url);
            if (masterDirs.has(vdhUrlDirKey(item.url)) && vdhIsHlsUrl(item.url, item) && (q || /\/(?:chunklist|audio|sub|subtitle|caption|index|video)[^/]*\.m3u8$/i.test(pathKey))) {
                continue;
            }
        }

        if (vdhIsHlsUrl(item.url, item)) {
            if (seenPaths.has(pathKey)) {
                continue;
            }
            seenPaths.add(pathKey);
        }

        candidates.push(item);
    }

    // Group standalone HLS quality URLs in the same directory (e.g. 1080p.m3u8 + 720p.m3u8) into 1 card
    const hlsByDir = new Map();
    const visible = [];
    for (const item of candidates) {
        if (vdhIsHlsUrl(item.url, item) && !(Array.isArray(item.variants) && item.variants.length > 0)) {
            const dir = vdhUrlDirKey(item.url);
            if (dir) {
                if (!hlsByDir.has(dir)) {
                    hlsByDir.set(dir, []);
                }
                hlsByDir.get(dir).push(item);
                continue;
            }
        }
        visible.push(item);
    }

    for (const group of hlsByDir.values()) {
        if (group.length === 1) {
            visible.push(group[0]);
            continue;
        }
        // Pick primary item (prefer generic/master-like filename, else highest quality)
        const variants = [];
        let primary = group[0];
        for (const g of group) {
            const q = vdhExtractQualityFromUrl(g.url);
            if (q) {
                variants.push({
                    url: g.url,
                    resolution: q,
                    bandwidth: vdhQualityScore(q) * 1000
                });
            }
            if (!q && vdhExtractQualityFromUrl(primary.url)) {
                primary = g;
            }
        }
        if (variants.length > 0) {
            variants.sort((a, b) => vdhQualityScore(b.resolution) - vdhQualityScore(a.resolution));
            if (vdhExtractQualityFromUrl(primary.url)) {
                primary = Object.assign({}, primary, { url: variants[0].url, filename: "", customFilename: primary.customFilename || "", title: primary.title || vdhPageTitle });
            }
            primary.variants = variants;
            primary.selectedVariantUrl = primary.selectedVariantUrl || variants[0].url;
        }
        visible.push(primary);
    }

    // Prefer master playlists / larger files first
    visible.sort((a, b) => {
        const am = Array.isArray(a.variants) && a.variants.length > 0 ? 1 : 0;
        const bm = Array.isArray(b.variants) && b.variants.length > 0 ? 1 : 0;
        if (am !== bm) {
            return bm - am;
        }
        return (b.size || 0) - (a.size || 0);
    });

    return visible;
}

function vdhFallbackSvg(type) {
    if (type === "audio") {
        return "<svg width='30' height='30' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.8'><path d='M9 18V5l12-2v13'/><circle cx='6' cy='18' r='3'/><circle cx='18' cy='16' r='3'/></svg>";
    }
    return "<svg width='30' height='30' viewBox='0 0 24 24' fill='currentColor'><polygon points='6 4 20 12 6 20 6 4'/></svg>";
}

function vdhFormatSpeed(bytesPerSec) {
    if (!bytesPerSec || bytesPerSec <= 0 || !isFinite(bytesPerSec)) {
        return "";
    }
    if (bytesPerSec >= 1024 * 1024) {
        return (bytesPerSec / (1024 * 1024)).toFixed(2) + "MB/s";
    }
    if (bytesPerSec >= 1024) {
        return Math.round(bytesPerSec / 1024) + "KB/s";
    }
    return Math.round(bytesPerSec) + "B/s";
}

function vdhRenderCardBottomHtml(item, index) {
    const url = item.url;
    const safeUrl = vdhEscapeHtml(url);
    const isHls = vdhIsHlsUrl(url, item);

    if (item.dlState && item.dlState.active) {
        const pct = Math.max(0, Math.min(100, Math.round(item.dlState.pct || 0)));
        const leftLabel = item.dlState.label ? item.dlState.label : (pct + "%");
        const rightLabel = item.dlState.speedText || "";
        return "<div class='vdh-card-progress-row'>" +
            "<div class='vdh-card-prog-pill'>" +
            "<div class='vdh-card-prog-fill' style='width:" + pct + "%'></div>" +
            "<div class='vdh-card-prog-text'>" +
            "<span class='vdh-prog-left'>" + vdhEscapeHtml(leftLabel) + "</span>" +
            "<span class='vdh-prog-right'>" + vdhEscapeHtml(rightLabel) + "</span>" +
            "</div></div>" +
            "<button type='button' class='vdh-btn-stop' data-url='" + safeUrl + "'>Stop</button>" +
            "</div>";
    }

    const formatLabel = isHls ? "HLS" : ((item.ext || "mp4").toUpperCase());
    let formatControl;
    if (isHls && Array.isArray(item.variants) && item.variants.length > 0) {
        formatControl = "<select class='vdh-quality-select' data-url='" + safeUrl + "'>";
        for (const v of item.variants) {
            const label = v.resolution || (v.bandwidth ? Math.round(v.bandwidth / 1000) + "kbps" : "HLS");
            const selected = (item.selectedVariantUrl || item.variants[0].url) === v.url ? " selected" : "";
            formatControl += "<option value='" + vdhEscapeHtml(v.url) + "'" + selected + ">" + vdhEscapeHtml(label) + "</option>";
        }
        formatControl += "</select>";
    } else {
        formatControl = "<span class='vdh-format-pill'>" + vdhEscapeHtml(formatLabel) + "</span>";
    }

    const dlBtnClass = isHls ? "vdh-btn-download vdh-dl-hls" : "vdh-btn-download vdh-dl";
    const expandOption = isHls
        ? "<button type='button' class='vdh-more-item vdh-expand-m3u8' data-url='" + safeUrl + "'>Inspect .m3u8</button>"
        : "";

    return "<div class='vdh-card-actions'>" +
        "<button type='button' class='vdh-icon-btn vdh-rename-btn' data-url='" + safeUrl + "' title='Rename'>" +
        "<svg width='13' height='13' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><path d='M12 20h9'/><path d='M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z'/></svg>" +
        "</button>" +
        formatControl +
        "<div class='vdh-dl-group'>" +
        "<button type='button' class='" + dlBtnClass + "' data-url='" + safeUrl + "' data-index='" + index + "' data-ext='" + vdhEscapeHtml(item.ext || "") + "'>" +
        "<svg width='13' height='13' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='2.3' stroke-linecap='round' stroke-linejoin='round'><path d='M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4'/><polyline points='7 10 12 15 17 10'/><line x1='12' y1='15' x2='12' y2='3'/></svg>" +
        vdhEscapeHtml(get_text("download", "Download")) +
        "</button>" +
        "<button type='button' class='vdh-btn-more' title='More options'>" +
        "<svg width='11' height='11' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'><polyline points='6 9 12 15 18 9'/></svg>" +
        "</button>" +
        "<div class='vdh-more-menu'>" +
        "<button type='button' class='vdh-more-item vdh-copy' data-url='" + safeUrl + "'>" + vdhEscapeHtml(get_text("copy", "Copy URL")) + "</button>" +
        "<button type='button' class='vdh-more-item vdh-open-tab' data-url='" + safeUrl + "'>Open URL</button>" +
        expandOption +
        "</div>" +
        "</div>" +
        "</div>";
}

function vdhBuildCardHtml(item, index) {
    const url = item.url;
    const safeUrl = vdhEscapeHtml(url);
    const isHls = vdhIsHlsUrl(url, item);
    const protoLabel = isHls ? "M3U8" : (item.ext === "mpd" ? "DASH" : "HTTP");
    const displayName = vdhGetDisplayFilename(item);
    const safeName = vdhEscapeHtml(displayName);
    const durText = vdhFormatDuration(item.duration || vdhPageDuration);
    const sizeText = vdhFormatBytes(item.size);
    const badgeText = durText || sizeText || (isHls ? "HLS" : (item.ext ? item.ext.toUpperCase() : "VIDEO"));
    const posterUrl = item.poster || vdhPagePoster;
    const isDownloading = Boolean(item.dlState && item.dlState.active);

    let thumbInner = vdhFallbackSvg(item.type);
    if (posterUrl && /^(https?:|data:image\/)/i.test(posterUrl)) {
        thumbInner = "<img class='vdh-thumb-img' src='" + vdhEscapeHtml(posterUrl) + "' alt=''>";
    }

    const nameBlock = vdhEditingUrl === url
        ? "<input type='text' class='vdh-rename-input' data-url='" + safeUrl + "' value='" + safeName + "'>"
        : "<a class='vdh-filename' target='_blank' rel='nofollow' href='" + safeUrl + "' title='" + safeUrl + "'>" + safeName + "</a>";

    const closeBtn = isDownloading
        ? ""
        : "<button type='button' class='vdh-card-close' data-url='" + safeUrl + "' title='Remove'>&times;</button>";

    let s = "<li class='vdh-card' data-url='" + safeUrl + "' data-index='" + index + "'>";
    s += "<div class='vdh-thumb' data-url='" + safeUrl + "' data-type='" + vdhEscapeHtml(item.type || "video") + "'>" +
        thumbInner +
        "<span class='vdh-thumb-badge'><span class='vdh-dot'></span>" + vdhEscapeHtml(badgeText) + "</span></div>";
    s += "<div class='vdh-card-body'>";
    s += "<div class='vdh-card-top'>" +
        "<span class='vdh-proto-pill'>" + protoLabel + "</span>" +
        "<div class='vdh-filename-wrap'>" + nameBlock + "</div>" +
        closeBtn +
        "</div>";
    s += "<div class='vdh-card-bottom'>" + vdhRenderCardBottomHtml(item, index) + "</div>";
    s += "</div></li>";
    return s;
}

function vdhUpdateCardProgressUI(url, pct, speedText, label) {
    const item = vdhMediaMap.get(url);
    if (!item) {
        return;
    }
    item.dlState = { active: true, pct: pct, speedText: speedText || "", label: label || "" };
    const card = $("#down li.vdh-card").filter(function() {
        return $(this).attr("data-url") === url;
    });
    if (card.length === 0) {
        return;
    }
    const progPill = card.find(".vdh-card-prog-pill");
    if (progPill.length === 0) {
        const idx = parseInt(card.attr("data-index"), 10) || 0;
        card.find(".vdh-card-close").hide();
        card.find(".vdh-card-bottom").html(vdhRenderCardBottomHtml(item, idx));
    } else {
        const clamped = Math.max(0, Math.min(100, Math.round(pct || 0)));
        progPill.find(".vdh-card-prog-fill").css("width", clamped + "%");
        progPill.find(".vdh-prog-left").text(label ? label : (clamped + "%"));
        progPill.find(".vdh-prog-right").text(speedText || "");
    }
}

function vdhClearCardProgressUI(url) {
    const item = vdhMediaMap.get(url);
    if (item) {
        delete item.dlState;
    }
    const card = $("#down li.vdh-card").filter(function() {
        return $(this).attr("data-url") === url;
    });
    if (card.length > 0 && item) {
        const idx = parseInt(card.attr("data-index"), 10) || 0;
        card.find(".vdh-card-close").show();
        card.find(".vdh-card-bottom").html(vdhRenderCardBottomHtml(item, idx));
    }
}

function vdhRenderSubList(titleKey, urls, forceDownload) {
    const list = (urls || []).filter((u) => typeof u === "string" && u.length > 0);
    const title = get_text(titleKey, titleKey);
    let s = "<div class='vdh-sublist-head'>";
    s += "<button type='button' class='vdh-btn' id='vdh-back-videos'>&larr; Videos</button>";
    s += "<h3 class='vdh-sublist-title'>" + vdhEscapeHtml(title) + (list.length ? " (" + list.length + ")" : "") + "</h3>";
    s += "<div>";
    if (forceDownload && list.length > 0) {
        s += "<button type='button' class='vdh-btn' id='vdh-dl-all'>" + vdhEscapeHtml(get_text("download_all", "Download All")) + "</button> ";
    }
    s += "<button type='button' class='vdh-btn' id='vdh-copy-all'>" + vdhEscapeHtml(get_text("copy_all", "Copy All")) + "</button>";
    s += "</div></div><ol class='vdh-sublist-ol'>";
    for (let i = 0; i < list.length; ++i) {
        const safe = vdhEscapeHtml(list[i]);
        const shown = vdhEscapeHtml(list[i].TrimToLength(max_url_length));
        s += "<li><a target='_blank' rel='nofollow' href='" + safe + "'>" + shown + "</a>";
        if (forceDownload || vdhIsDownloadable(list[i])) {
            s += "<button type='button' class='vdh-btn vdh-sub-dl' data-url='" + safe + "' data-index='" + i + "'>" +
                vdhEscapeHtml(get_text("download", "Download")) + "</button>";
        }
        s += "<button type='button' class='vdh-btn vdh-copy' data-url='" + safe + "'>" +
            vdhEscapeHtml(get_text("copy", "Copy")) + "</button></li>";
    }
    s += "</ol>";
    return s;
}

function vdhRenderCurrentMedia() {
    const items = vdhGetVisibleMediaItems();
    if (items.length === 0) {
        $('div#down').html(
            "<div class='vdh-empty'>" +
            "<div class='vdh-empty-icon'><svg width='36' height='36' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.5'><polygon points='23 7 16 12 23 17 23 7'/><rect x='1' y='5' width='15' height='14' rx='2' ry='2'/></svg></div>" +
            "<div class='vdh-empty-title'>" + vdhEscapeHtml(get_text("not_found", "No media detected yet")) + "</div>" +
            "<div class='vdh-empty-sub'>Play the video on the page, then click \"No video?\" below to rescan.</div>" +
            "</div>"
        );
        return;
    }
    let html = "<ul class='vdh-cards'>";
    for (let i = 0; i < items.length; ++i) {
        html += vdhBuildCardHtml(items[i], i);
    }
    html += "</ul>";
    $('div#down').html(html);

    // Replace any broken poster image gracefully without showing broken image icon
    $('#down img.vdh-thumb-img').on('error', function() {
        const thumb = $(this).closest('.vdh-thumb');
        const type = thumb.attr('data-type') || 'video';
        $(this).replaceWith(vdhFallbackSvg(type));
        const url = thumb.attr('data-url');
        const item = vdhMediaMap.get(url);
        if (item) {
            item.poster = "";
        }
        if (vdhPagePoster === $(this).attr('src')) {
            vdhPagePoster = "";
        }
        vdhCaptureVideoThumb(true);
    });

    if (vdhEditingUrl) {
        const inp = $('input.vdh-rename-input').first();
        if (inp.length) {
            inp.focus().select();
        }
    }
}

// Crop real video frame from the active tab when canvas.toDataURL was CORS-tainted or poster missing
function vdhCaptureVideoThumb(forceUpdate, onFrame) {
    if (vdhCaptureInFlight || !vdhPageVideoRect || !vdhActiveTab || typeof vdhActiveTab.windowId !== "number") {
        return;
    }
    if (!forceUpdate && vdhPagePoster && vdhPagePoster.startsWith("data:image/")) {
        return;
    }
    if (!chrome || !chrome.tabs || typeof chrome.tabs.captureVisibleTab !== "function") {
        return;
    }
    vdhCaptureInFlight = true;
    try {
        chrome.tabs.captureVisibleTab(vdhActiveTab.windowId, { format: "jpeg", quality: 75 }, function(dataUrl) {
            vdhCaptureInFlight = false;
            if (chrome.runtime && chrome.runtime.lastError) {
                return;
            }
            if (!dataUrl) {
                return;
            }
            const img = new Image();
            img.onload = function() {
                const r = vdhPageVideoRect;
                if (!r || r.width <= 0 || r.height <= 0) {
                    return;
                }
                const dpr = r.dpr || 1;
                const sx = Math.max(0, Math.round(r.x * dpr));
                const sy = Math.max(0, Math.round(r.y * dpr));
                const sw = Math.min(img.width - sx, Math.round(r.width * dpr));
                const sh = Math.min(img.height - sy, Math.round(r.height * dpr));
                if (sw < 20 || sh < 20) {
                    return;
                }
                const canvas = document.createElement("canvas");
                canvas.width = 288;
                canvas.height = Math.max(1, Math.round((sh / sw) * 288));
                const ctx = canvas.getContext("2d");
                if (!ctx) {
                    return;
                }
                ctx.drawImage(img, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
                const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
                let lumaSum = 0;
                let samples = 0;
                for (let p = 0; p < imgData.length; p += 16) {
                    lumaSum += (imgData[p] + imgData[p + 1] + imgData[p + 2]) / 3;
                    samples++;
                }
                if (samples > 0 && (lumaSum / samples) < 12) {
                    // Reject pure-black frames so we don't replace fallback play icon with solid black
                    return;
                }
                const cropped = canvas.toDataURL("image/jpeg", 0.78);
                vdhPagePoster = cropped;
                if (typeof onFrame === "function") {
                    onFrame(cropped);
                } else {
                    for (const it of vdhMediaMap.values()) {
                        if (!it.poster || !it.poster.startsWith("data:image/")) {
                            it.poster = cropped;
                        }
                    }
                    vdhRenderCurrentMedia();
                }
            };
            img.src = dataUrl;
        });
    } catch (_e) {
        vdhCaptureInFlight = false;
    }
}

async function vdhProbeItemSize(item) {
    if (!item || item.size > 0 || vdhIsHlsUrl(item.url, item) || vdhHeadProbed.has(item.url)) {
        return;
    }
    if (vdhHeadProbed.size >= 8) {
        return;
    }
    vdhHeadProbed.add(item.url);
    try {
        const res = await fetch(item.url, { method: "HEAD", credentials: "include" });
        if (!res.ok) {
            return;
        }
        const len = parseInt(res.headers.get("content-length") || "0", 10);
        const disp = res.headers.get("content-disposition") || "";
        let dispName = "";
        const m = /filename\*?=(?:UTF-8'')?["']?([^"';\r\n]+)/i.exec(disp);
        if (m && m[1]) {
            try {
                dispName = decodeURIComponent(m[1].trim());
            } catch (_e) {
                dispName = m[1].trim();
            }
        }
        const current = vdhMediaMap.get(item.url);
        if (current && ((len > 0 && !current.size) || (dispName && !current.filename))) {
            if (len > 0 && !current.size) {
                current.size = len;
            }
            if (dispName && !current.filename) {
                current.filename = dispName;
            }
            vdhRenderCurrentMedia();
        }
    } catch (_e) {
        // ignore HEAD failure
    }
}

async function vdhPeekHlsVariants(item) {
    if (!item || !vdhIsHlsUrl(item.url, item) || vdhHlsPeeked.has(item.url)) {
        return;
    }
    vdhHlsPeeked.add(item.url);
    try {
        const res = await fetch(item.url, { credentials: "include" });
        if (!res.ok) {
            return;
        }
        const effectiveUrl = res.url || item.url;
        const text = await res.text();
        if (!/#EXTM3U|#EXTINF:|#EXT-X-/i.test(text)) {
            return;
        }
        const parsed = vdhParseM3u8(text, effectiveUrl);
        const current = vdhMediaMap.get(item.url);
        if (!current) {
            return;
        }
        let changed = false;

        if (parsed.variants.length > 0) {
            parsed.variants.sort((a, b) => b.bandwidth - a.bandwidth);
            current.variants = parsed.variants;
            current.selectedVariantUrl = parsed.variants[0].url;
            for (const v of parsed.variants) {
                vdhChildPlaylistUrls.add(v.url);
                vdhChildPlaylistPaths.add(vdhUrlPathKey(v.url));
            }
            for (const mt of parsed.mediaTracks) {
                vdhChildPlaylistUrls.add(mt);
                vdhChildPlaylistPaths.add(vdhUrlPathKey(mt));
            }
            changed = true;

            // Fetch top variant briefly to extract exact total duration
            if (!current.duration) {
                try {
                    const vRes = await fetch(parsed.variants[0].url, { credentials: "include" });
                    if (vRes.ok) {
                        const vEffective = vRes.url || parsed.variants[0].url;
                        const vParsed = vdhParseM3u8(await vRes.text(), vEffective);
                        if (vParsed.duration > 0) {
                            current.duration = vParsed.duration;
                            changed = true;
                        }
                    }
                } catch (_e) {
                    // ignore duration peek error
                }
            }
        } else if (parsed.duration > 0 && !current.duration) {
            current.duration = parsed.duration;
            changed = true;
        }

        if (changed) {
            vdhRenderCurrentMedia();
        }
    } catch (_e) {
        // ignore peek errors
    }
}

function vdhAddMediaItems(items) {
    if (!items) {
        return;
    }
    const arr = Array.isArray(items) ? items : [items];
    let changed = false;
    const newlyAdded = [];
    for (const raw of arr) {
        const item = vdhNormalizeItem(raw);
        if (!item) {
            continue;
        }
        if (item.url.startsWith("blob:") || item.url.startsWith("data:")) {
            continue;
        }
        const existing = vdhMediaMap.get(item.url);
        if (!existing) {
            vdhMediaMap.set(item.url, item);
            newlyAdded.push(item);
            changed = true;
        } else {
            const fields = ["size", "duration", "ext", "filename", "poster", "title"];
            for (const f of fields) {
                if (!existing[f] && item[f]) {
                    existing[f] = item[f];
                    changed = true;
                }
            }
        }
    }
    if (changed) {
        vdhRenderCurrentMedia();
        for (const it of newlyAdded) {
            if (vdhIsHlsUrl(it.url, it)) {
                vdhPeekHlsVariants(it);
            } else {
                vdhProbeItemSize(it);
            }
        }
    }
}

function setUrlOffline(url) {
    vdhAddMediaItems([url]);
}

function setUrlOfflineArray(urls) {
    vdhAddMediaItems(urls);
}

// ---- Hover preview inside thumbnail ----
function vdhStopThumbPreview($thumb) {
    if (vdhHoverTimer) {
        clearInterval(vdhHoverTimer);
        vdhHoverTimer = null;
    }
    if (vdhHoverAbort) {
        vdhHoverAbort.abort();
        vdhHoverAbort = null;
    }
    const vids = ($thumb ? $thumb.find("video.vdh-thumb-video") : $("video.vdh-thumb-video"));
    vids.each(function() {
        try {
            this.pause();
            if (this.src && this.src.startsWith("blob:")) {
                URL.revokeObjectURL(this.src);
            }
            this.removeAttribute("src");
            this.load();
        } catch (_e) {
            // ignore cleanup errors
        }
    }).remove();
}

async function vdhStartThumbPreview($thumb) {
    vdhStopThumbPreview();
    const url = $thumb.attr("data-url");
    if (!url) {
        return;
    }
    const item = vdhMediaMap.get(url);
    const isHls = vdhIsHlsUrl(url, item);

    if (!isHls && item && item.type !== "audio") {
        const video = document.createElement("video");
        video.className = "vdh-thumb-video";
        video.muted = true;
        video.autoplay = true;
        video.loop = true;
        video.playsInline = true;
        video.src = url;
        video.addEventListener("error", () => video.remove());
        $thumb.append(video);
        const p = video.play();
        if (p && typeof p.catch === "function") {
            p.catch(() => {});
        }
        return;
    }

    // For HLS fMP4 streams, try MediaSource preview of first segments
    if (isHls && typeof MediaSource !== "undefined") {
        const controller = new AbortController();
        vdhHoverAbort = controller;
        try {
            const target = (item && item.selectedVariantUrl) ? item.selectedVariantUrl : url;
            const res = await fetch(target, { credentials: "include", signal: controller.signal });
            if (res.ok) {
                let effUrl = res.url || target;
                let parsed = vdhParseM3u8(await res.text(), effUrl);
                let mediaUrl = effUrl;
                if (parsed.variants.length > 0 && parsed.segments.length === 0) {
                    parsed.variants.sort((a, b) => a.bandwidth - b.bandwidth);
                    mediaUrl = parsed.variants[0].url;
                    const vRes = await fetch(mediaUrl, { credentials: "include", signal: controller.signal });
                    if (vRes.ok) {
                        const vEff = vRes.url || mediaUrl;
                        parsed = vdhParseM3u8(await vRes.text(), vEff);
                    }
                }
                if (parsed.mapUri && parsed.segments.length > 0 && !controller.signal.aborted) {
                    const ms = new MediaSource();
                    const video = document.createElement("video");
                    video.className = "vdh-thumb-video";
                    video.muted = true;
                    video.autoplay = true;
                    video.loop = true;
                    video.playsInline = true;
                    video.src = URL.createObjectURL(ms);
                    $thumb.append(video);
                    ms.addEventListener("sourceopen", async () => {
                        try {
                            const sb = ms.addSourceBuffer('video/mp4; codecs="avc1.42E01E, mp4a.40.2"');
                            const appendBuf = (buf) => new Promise((resolve, reject) => {
                                sb.addEventListener("updateend", resolve, { once: true });
                                sb.addEventListener("error", reject, { once: true });
                                sb.appendBuffer(buf);
                            });
                            const mapRes = await fetch(parsed.mapUri, { credentials: "include", signal: controller.signal });
                            await appendBuf(await mapRes.arrayBuffer());
                            for (let i = 0; i < Math.min(2, parsed.segments.length); ++i) {
                                if (controller.signal.aborted) {
                                    break;
                                }
                                const sRes = await fetch(parsed.segments[i].url, { credentials: "include", signal: controller.signal });
                                await appendBuf(await sRes.arrayBuffer());
                            }
                            if (ms.readyState === "open") {
                                ms.endOfStream();
                            }
                        } catch (_e) {
                            video.remove();
                        }
                    }, { once: true });
                    return;
                }
            }
        } catch (_e) {
            // fall through to live tab frame preview
        }
    }

    // Fallback for MPEG-TS HLS: live frame preview from the playing tab video
    if (vdhPageVideoRect) {
        const updateThumbImg = (dataUrl) => {
            let img = $thumb.find("img.vdh-thumb-img");
            if (img.length === 0) {
                $thumb.find("svg").remove();
                img = $("<img class='vdh-thumb-img' alt=''>");
                $thumb.prepend(img);
            }
            img.attr("src", dataUrl);
        };
        vdhCaptureVideoThumb(true, updateThumbImg);
        vdhHoverTimer = setInterval(() => {
            vdhCaptureVideoThumb(true, updateThumbImg);
        }, 380);
    }
}

// ---- Local in-browser HLS (.m3u8) parser, optional AES-128 decryptor & merger ----
function vdhSetHlsProgress(percent, text, showCancel = true) {
    const box = $("#vdh-hls-progress");
    if (box.length === 0) {
        return;
    }
    const pct = Math.max(0, Math.min(100, Math.round(percent)));
    let html = "<div>" + vdhEscapeHtml(text) + "</div>";
    html += "<div class='vdh-hls-bar-wrap'><div class='vdh-hls-bar' style='width:" + pct + "%'></div></div>";
    if (showCancel) {
        html += "<button type='button' class='vdh-btn' id='vdh-hls-cancel'>Cancel</button>";
    }
    box.html(html).show();
}

function vdhHideHlsProgress(delayMs = 0) {
    const box = $("#vdh-hls-progress");
    if (delayMs > 0) {
        setTimeout(() => box.fadeOut(300), delayMs);
    } else {
        box.hide();
    }
}

function vdhParseHlsAttributes(attrStr) {
    const attrs = {};
    const re = /([A-Z0-9-]+)=("([^"]*)"|([^,]*))/g;
    let m;
    while ((m = re.exec(attrStr)) !== null) {
        attrs[m[1]] = m[3] !== undefined ? m[3] : m[4];
    }
    return attrs;
}

function vdhParseM3u8(text, baseUrl) {
    const lines = text.split(/\r?\n/);
    const variants = [];
    const mediaTracks = [];
    const segments = [];
    let mapUri = null;
    let currentKey = null;
    let mediaSequence = 0;
    let totalDuration = 0;
    let pendingBandwidth = 0;
    let pendingResolution = "";
    let pendingByteRange = null;
    let lastRangeEnd = 0;

    for (let i = 0; i < lines.length; ++i) {
        const line = lines[i].trim();
        if (!line) {
            continue;
        }
        if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
            const n = parseInt(line.split(":")[1], 10);
            if (!isNaN(n)) {
                mediaSequence = n;
            }
        } else if (line.startsWith("#EXTINF:")) {
            const dur = parseFloat(line.substring("#EXTINF:".length).split(",")[0]);
            if (!isNaN(dur) && dur > 0) {
                totalDuration += dur;
            }
        } else if (line.startsWith("#EXT-X-BYTERANGE:")) {
            const br = line.substring("#EXT-X-BYTERANGE:".length).trim();
            const parts = br.split("@");
            const len = parseInt(parts[0], 10);
            const start = parts.length > 1 ? parseInt(parts[1], 10) : lastRangeEnd;
            if (!isNaN(len) && !isNaN(start)) {
                pendingByteRange = { start: start, end: start + len - 1 };
                lastRangeEnd = start + len;
            }
        } else if (line.startsWith("#EXT-X-MEDIA:")) {
            const attrs = vdhParseHlsAttributes(line.substring("#EXT-X-MEDIA:".length));
            if (attrs.URI) {
                try {
                    mediaTracks.push(new URL(attrs.URI, baseUrl).href);
                } catch (_e) {
                    // ignore
                }
            }
        } else if (line.startsWith("#EXT-X-STREAM-INF:")) {
            const attrs = vdhParseHlsAttributes(line.substring("#EXT-X-STREAM-INF:".length));
            pendingBandwidth = parseInt(attrs.BANDWIDTH || "0", 10) || 0;
            pendingResolution = attrs.RESOLUTION || "";
        } else if (line.startsWith("#EXT-X-MAP:")) {
            const attrs = vdhParseHlsAttributes(line.substring("#EXT-X-MAP:".length));
            if (attrs.URI) {
                mapUri = new URL(attrs.URI, baseUrl).href;
            }
        } else if (line.startsWith("#EXT-X-KEY:")) {
            const attrs = vdhParseHlsAttributes(line.substring("#EXT-X-KEY:".length));
            if (attrs.METHOD === "NONE") {
                currentKey = null;
            } else {
                currentKey = {
                    method: attrs.METHOD || "",
                    uri: attrs.URI ? new URL(attrs.URI, baseUrl).href : "",
                    iv: attrs.IV || null
                };
            }
        } else if (!line.startsWith("#")) {
            let resolved;
            try {
                resolved = new URL(line, baseUrl).href;
            } catch (_e) {
                continue;
            }
            if (pendingBandwidth > 0 || pendingResolution) {
                variants.push({
                    url: resolved,
                    bandwidth: pendingBandwidth,
                    resolution: pendingResolution
                });
                pendingBandwidth = 0;
                pendingResolution = "";
            } else {
                segments.push({
                    url: resolved,
                    key: currentKey,
                    seq: mediaSequence + segments.length,
                    byteRange: pendingByteRange
                });
                pendingByteRange = null;
            }
        }
    }

    return { variants, mediaTracks, segments, mapUri, duration: Math.round(totalDuration) };
}

function vdhParseHexIv(ivHex, seq) {
    const iv = new Uint8Array(16);
    if (ivHex && ivHex.toLowerCase().startsWith("0x")) {
        const hex = ivHex.slice(2).padStart(32, "0");
        for (let i = 0; i < 16; ++i) {
            iv[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
        }
        return iv;
    }
    let val = seq;
    for (let i = 15; i >= 8 && val > 0; --i) {
        iv[i] = val & 0xff;
        val = Math.floor(val / 256);
    }
    return iv;
}

async function vdhDownloadHls(m3u8Url, customName) {
    if (vdhActiveHlsAbort) {
        vdhActiveHlsAbort.abort();
    }
    const controller = new AbortController();
    vdhActiveHlsAbort = controller;
    const signal = controller.signal;

    try {
        const item = vdhMediaMap.get(m3u8Url);
        let targetUrl = (item && item.selectedVariantUrl) ? item.selectedVariantUrl : m3u8Url;
        vdhHideHlsProgress(0);
        vdhUpdateCardProgressUI(m3u8Url, 0, "", "0%");
        let res = await fetch(targetUrl, { credentials: "include", signal });
        if (!res.ok) {
            throw new Error("HTTP " + res.status);
        }
        let effectiveUrl = res.url || targetUrl;
        let text = await res.text();
        if (!/#EXTM3U|#EXTINF:|#EXT-X-/i.test(text)) {
            throw new Error("Invalid M3U8 playlist response");
        }
        let parsed = vdhParseM3u8(text, effectiveUrl);

        if (parsed.variants.length > 0 && parsed.segments.length === 0) {
            parsed.variants.sort((a, b) => b.bandwidth - a.bandwidth);
            targetUrl = parsed.variants[0].url;
            vdhUpdateCardProgressUI(m3u8Url, 1, "", "1%");
            res = await fetch(targetUrl, { credentials: "include", signal });
            if (!res.ok) {
                throw new Error("HTTP " + res.status);
            }
            effectiveUrl = res.url || targetUrl;
            text = await res.text();
            if (!/#EXTM3U|#EXTINF:|#EXT-X-/i.test(text)) {
                throw new Error("Invalid variant M3U8 playlist");
            }
            parsed = vdhParseM3u8(text, effectiveUrl);
        }

        if (parsed.segments.length === 0) {
            throw new Error("No media segments found in playlist");
        }

        const keyCache = new Map();
        const getCryptoKey = async (keyUri) => {
            if (keyCache.has(keyUri)) {
                return keyCache.get(keyUri);
            }
            const kRes = await fetch(keyUri, { credentials: "include", signal });
            if (!kRes.ok) {
                throw new Error("Failed to fetch decryption key (HTTP " + kRes.status + ")");
            }
            const rawKey = await kRes.arrayBuffer();
            const cryptoKey = await crypto.subtle.importKey("raw", rawKey, { name: "AES-CBC" }, false, ["decrypt"]);
            keyCache.set(keyUri, cryptoKey);
            return cryptoKey;
        };

        const buffers = new Array(parsed.segments.length + (parsed.mapUri ? 1 : 0));
        let offset = 0;

        if (parsed.mapUri) {
            const mapRes = await fetch(parsed.mapUri, { credentials: "include", signal });
            if (!mapRes.ok) {
                throw new Error("Failed to fetch init segment");
            }
            buffers[0] = new Uint8Array(await mapRes.arrayBuffer());
            offset = 1;
        }

        const total = parsed.segments.length;
        let completed = 0;
        let nextIndex = 0;
        const isYtTarget = /youtube\.com|googlevideo\.com/i.test(targetUrl) || (vdhActiveTab && /youtube\.com/i.test(vdhActiveTab.url || ""));
        const useThrottle = vdhThrottleYoutube && isYtTarget;
        const concurrency = useThrottle ? 2 : 6;
        const speedWindow = [];
        const dlStartTime = Date.now();

        const worker = async () => {
            while (nextIndex < total) {
                if (signal.aborted) {
                    throw new DOMException("Aborted", "AbortError");
                }
                const idx = nextIndex++;
                if (useThrottle && idx > 0) {
                    await new Promise((r) => setTimeout(r, 150));
                }
                const seg = parsed.segments[idx];
                const fetchOpts = { credentials: "include", signal };
                if (seg.byteRange) {
                    fetchOpts.headers = { Range: "bytes=" + seg.byteRange.start + "-" + seg.byteRange.end };
                }
                let segRes = await fetch(seg.url, fetchOpts);
                if (!segRes.ok && (segRes.status === 403 || segRes.status === 404)) {
                    segRes = await fetch(seg.url, Object.assign({}, fetchOpts, { credentials: "omit" }));
                }
                if (!segRes.ok) {
                    const aboutEl = $('textarea#about');
                    if (aboutEl.length) {
                        aboutEl.val(aboutEl.val() + "\nHLS segment error (" + segRes.status + "): " + seg.url);
                    }
                    throw new Error("Segment " + (idx + 1) + " failed (HTTP " + segRes.status + ")");
                }
                let data = await segRes.arrayBuffer();

                if (seg.key && seg.key.method) {
                    if (seg.key.method === "AES-128") {
                        const cryptoKey = await getCryptoKey(seg.key.uri);
                        const iv = vdhParseHexIv(seg.key.iv, seg.seq);
                        data = await crypto.subtle.decrypt({ name: "AES-CBC", iv: iv }, cryptoKey, data);
                    } else if (seg.key.method !== "NONE") {
                        throw new Error("Unsupported encryption: " + seg.key.method);
                    }
                }

                const now = Date.now();
                speedWindow.push({ t: now, bytes: data.byteLength });
                while (speedWindow.length > 1 && now - speedWindow[0].t > 2000) {
                    speedWindow.shift();
                }
                let windowBytes = 0;
                for (let sw = 0; sw < speedWindow.length; ++sw) {
                    windowBytes += speedWindow[sw].bytes;
                }
                const elapsedSec = Math.max(0.25, (now - Math.max(dlStartTime, speedWindow[0].t - 250)) / 1000);
                const speedText = vdhFormatSpeed(windowBytes / elapsedSec);

                buffers[idx + offset] = new Uint8Array(data);
                completed++;
                const pct = (completed / total) * 100;
                vdhUpdateCardProgressUI(m3u8Url, pct, speedText);
            }
        };

        const workers = [];
        for (let w = 0; w < Math.min(concurrency, total); ++w) {
            workers.push(worker());
        }
        await Promise.all(workers);

        let mime = parsed.mapUri ? "video/mp4" : "video/mp2t";
        let ext = parsed.mapUri ? "mp4" : "ts";
        let blobParts = buffers;

        if (!parsed.mapUri && typeof VDH_TS2MP4 !== "undefined" && typeof VDH_TS2MP4.createParser === "function") {
            vdhUpdateCardProgressUI(m3u8Url, 100, "MP4...", "MP4");
            await new Promise((r) => setTimeout(r, 10));
            try {
                const parser = VDH_TS2MP4.createParser();
                const segCount = buffers.length;
                for (let s = 0; s < segCount; ++s) {
                    if (buffers[s] && buffers[s].byteLength > 0) {
                        parser.feed(buffers[s]);
                    }
                    if (s > 0 && s % 40 === 0) {
                        const convPct = Math.round((s / segCount) * 100);
                        vdhUpdateCardProgressUI(m3u8Url, convPct, "MP4 " + convPct + "%", convPct + "%");
                        await new Promise((r) => setTimeout(r, 0));
                    }
                }
                const mp4Parts = parser.finish();
                if (mp4Parts && mp4Parts.length > 0) {
                    buffers.length = 0;
                    blobParts = mp4Parts;
                    mime = "video/mp4";
                    ext = "mp4";
                }
            } catch (_e) {
                // fall back to raw .ts if stream codec is non-H.264/AAC
            }
        }

        vdhUpdateCardProgressUI(m3u8Url, 100, "Saving...", "100%");
        const blob = new Blob(blobParts, { type: mime });
        blobParts.length = 0;
        const blobUrl = URL.createObjectURL(blob);

        let filename;
        if (customName) {
            const clean = sanitizeFilename(customName);
            const dot = clean.lastIndexOf(".");
            const stem = dot === -1 ? clean : clean.substring(0, dot);
            filename = (stem || "video") + "." + ext;
        } else {
            const baseName = sanitizeFilename(vdhPageTitle) || "video";
            filename = baseName + "." + ext;
        }

        const subdir = vdhGetTargetSubdir(vdhActiveTab && vdhActiveTab.url ? vdhActiveTab.url : "");
        const fullDownloadPath = subdir + filename;

        if (typeof chrome !== "undefined" && chrome.downloads && chrome.downloads.download) {
            chrome.downloads.download({ url: blobUrl, filename: fullDownloadPath, saveAs: false }, function(downloadId) {
                if (chrome.runtime && chrome.runtime.lastError) {
                    const a = document.createElement("a");
                    a.href = blobUrl;
                    a.download = filename;
                    a.click();
                } else if (chrome.downloads.onChanged && typeof downloadId === "number") {
                    const onChanged = (delta) => {
                        if (delta.id === downloadId && delta.state && (delta.state.current === "complete" || delta.state.current === "interrupted")) {
                            chrome.downloads.onChanged.removeListener(onChanged);
                            URL.revokeObjectURL(blobUrl);
                        }
                    };
                    chrome.downloads.onChanged.addListener(onChanged);
                }
                setTimeout(() => URL.revokeObjectURL(blobUrl), 120000);
            });
        } else {
            const a = document.createElement("a");
            a.href = blobUrl;
            a.download = filename;
            a.click();
            setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
        }

        vdhClearCardProgressUI(m3u8Url);
        vdhToast("Download complete!");
    } catch (err) {
        vdhClearCardProgressUI(m3u8Url);
        if (err && err.name === "AbortError") {
            vdhToast("Download cancelled");
            vdhHideHlsProgress(0);
        } else {
            vdhSetHlsProgress(0, "HLS download failed: " + (err && err.message ? err.message : String(err)), false);
            vdhHideHlsProgress(5000);
        }
    } finally {
        if (vdhActiveHlsAbort === controller) {
            vdhActiveHlsAbort = null;
        }
    }
}

document.addEventListener('DOMContentLoaded', async function() {
    const showView = (viewId) => {
        $("#vdh-main-view, #vdh-settings-view, #vdh-log-view").hide();
        $("#" + viewId).show();
    };

    chrome.storage.sync.get('video_downloader_settings', function(data) {
        if (data && data.video_downloader_settings) {
            const settings = data.video_downloader_settings;
            const lang = settings['lang'];
            if (settings['m3u8']) {
                m3u8_url = settings['m3u8'];
            }
            if (lang) {
                $("select#lang").val(lang);
            }
            if (settings['dark']) {
                $("body").addClass("vdh-dark");
                $("input#dark").prop("checked", true);
            }
            if (settings['subdir']) {
                vdhSubdir = vdhNormalizeSubdir(settings['subdir']);
                $("input#vdh-subdir").val(vdhSubdir);
            }
            if (settings['namingMode']) {
                vdhNamingMode = settings['namingMode'];
                $("select#vdh-naming-mode").val(vdhNamingMode);
            }
            if (settings['domainRules']) {
                vdhDomainRulesText = settings['domainRules'];
                $("textarea#vdh-domain-rules").val(vdhDomainRulesText);
            }
            if (typeof settings['preferOriginalAudio'] === "boolean") {
                vdhPreferOriginalAudio = settings['preferOriginalAudio'];
                $("input#vdh-prefer-original").prop("checked", vdhPreferOriginalAudio);
            }
            if (typeof settings['throttleYoutube'] === "boolean") {
                vdhThrottleYoutube = settings['throttleYoutube'];
                $("input#vdh-throttle-youtube").prop("checked", vdhThrottleYoutube);
            }
        }
        const manifest = chrome.runtime.getManifest();
        const app_name = manifest.name + " v" + manifest.version;
        $('textarea#about').val(get_text('application', 'Application') + ': ' + app_name + '\n' + get_text('chrome_version', 'Chrome Version') + ': ' + getChromeVersion());

        ui_translate();
    });

    $("#vdh-btn-settings").click(() => showView("vdh-settings-view"));
    $("#vdh-btn-log").click(() => showView("vdh-log-view"));
    $("#vdh-back-from-settings, #vdh-back-from-log").click(() => showView("vdh-main-view"));

    $("#vdh-copy-info").click(function() {
        const manifest = chrome.runtime.getManifest();
        const info = [
            manifest.name + " v" + manifest.version,
            "Chrome: " + getChromeVersion(),
            "UserAgent: " + navigator.userAgent,
            "Subdirectory: " + (vdhSubdir || "(default)"),
            "Naming mode: " + vdhNamingMode
        ].join("\n");
        vdhCopy(info);
    });

    $("#vdh-change-dl-dir").click(function() {
        if (chrome && chrome.tabs && chrome.tabs.create) {
            chrome.tabs.create({ url: "chrome://settings/downloads" });
        }
    });

    $("#vdh-toggle-smartnaming").click(function() {
        $("#vdh-smartnaming-panel").slideToggle(150);
    });

    $("#vdh-subdir, #vdh-naming-mode, #vdh-domain-rules, #vdh-prefer-original, #vdh-throttle-youtube").on("change", function() {
        saveSettings(false);
        vdhRenderCurrentMedia();
    });

    $('button#setting_save_btn').click(function() {
        saveSettings();
        ui_translate();
    });

    $('input#dark').change(function() {
        if ($(this).is(':checked')) {
            $('body').addClass('vdh-dark');
        } else {
            $('body').removeClass('vdh-dark');
        }
        saveSettings(false);
    });

    // Hover preview on thumbnails
    $('#down').on('mouseenter', '.vdh-thumb', function() {
        vdhStartThumbPreview($(this));
    });
    $('#down').on('mouseleave', '.vdh-thumb', function() {
        vdhStopThumbPreview($(this));
    });

    $(document).on('click', function(e) {
        if (!$(e.target).closest('.vdh-dl-group').length) {
            $('.vdh-more-menu').removeClass('open');
        }
    });

    $('#down').on('click', '.vdh-btn-more', function(e) {
        e.stopPropagation();
        const menu = $(this).siblings('.vdh-more-menu');
        const wasOpen = menu.hasClass('open');
        $('.vdh-more-menu').removeClass('open');
        if (!wasOpen) {
            menu.addClass('open');
        }
    });

    $('#down').on('click', '.vdh-open-tab', function() {
        const u = $(this).attr('data-url');
        $('.vdh-more-menu').removeClass('open');
        if (u) {
            window.open(u, "_blank");
        }
    });

    $('#down').on('click', '.vdh-dl', function() {
        const url = $(this).attr('data-url');
        const idx = parseInt($(this).attr('data-index'), 10);
        const ext = $(this).attr('data-ext') || "";
        const item = vdhMediaMap.get(url);
        const customName = item ? vdhGetDisplayFilename(item) : "";
        vdhDownload(url, isNaN(idx) ? -1 : idx, ext, customName);
    });

    $('#down').on('click', '.vdh-dl-hls', function() {
        const url = $(this).attr('data-url');
        const item = vdhMediaMap.get(url);
        const customName = item ? vdhGetDisplayFilename(item) : "";
        vdhDownloadHls(url, customName);
    });

    $('#down').on('change', '.vdh-quality-select', function() {
        const url = $(this).attr('data-url');
        const item = vdhMediaMap.get(url);
        if (item) {
            item.selectedVariantUrl = $(this).val();
        }
    });

    $('#down').on('click', '.vdh-rename-btn', function() {
        const url = $(this).attr('data-url');
        vdhEditingUrl = vdhEditingUrl === url ? "" : url;
        vdhRenderCurrentMedia();
    });

    const commitRename = (inputEl) => {
        const url = $(inputEl).attr('data-url');
        const newVal = $(inputEl).val().trim();
        const item = vdhMediaMap.get(url);
        if (item && newVal) {
            item.customFilename = newVal;
        }
        vdhEditingUrl = "";
        vdhRenderCurrentMedia();
    };

    $('#down').on('keydown', '.vdh-rename-input', function(e) {
        if (e.key === "Enter") {
            e.preventDefault();
            commitRename(this);
        } else if (e.key === "Escape") {
            vdhEditingUrl = "";
            vdhRenderCurrentMedia();
        }
    });
    $('#down').on('blur', '.vdh-rename-input', function() {
        if (vdhEditingUrl) {
            commitRename(this);
        }
    });

    $('#down').on('click', '.vdh-card-close', function() {
        const url = $(this).attr('data-url');
        vdhMediaMap.delete(url);
        if (vdhActiveTab && typeof vdhActiveTab.id === "number") {
            chrome.runtime.sendMessage({ action: "removeCapturedItem", tabId: vdhActiveTab.id, url: url });
        }
        vdhRenderCurrentMedia();
    });

    $('#down').on('click', '.vdh-expand-m3u8', function() {
        $('.vdh-more-menu').removeClass('open');
        process_m3u8($(this).attr('data-url'));
    });

    $('#down').on('click', '.vdh-btn-stop', function() {
        if (vdhActiveHlsAbort) {
            vdhActiveHlsAbort.abort();
        }
    });

    $('#vdh-hls-progress').on('click', '#vdh-hls-cancel', function() {
        if (vdhActiveHlsAbort) {
            vdhActiveHlsAbort.abort();
        }
    });

    $('#down').on('click', '.vdh-copy', function() {
        $('.vdh-more-menu').removeClass('open');
        vdhCopy($(this).attr('data-url'));
    });

    $('#down').on('click', '#vdh-back-videos', function() {
        vdhRenderCurrentMedia();
    });

    $('#down').on('click', '.vdh-sub-dl', function() {
        const idx = parseInt($(this).attr('data-index'), 10);
        vdhDownload($(this).attr('data-url'), isNaN(idx) ? -1 : idx);
    });

    $('#down').on('click', '#vdh-dl-all', function() {
        $('#down .vdh-sub-dl').each(function() {
            const idx = parseInt($(this).attr('data-index'), 10);
            vdhDownload($(this).attr('data-url'), isNaN(idx) ? -1 : idx);
        });
    });

    $('#down').on('click', '#vdh-copy-all', function() {
        const urls = [];
        $('#down .vdh-sublist-ol li a').each(function() {
            urls.push($(this).attr('href'));
        });
        vdhCopy(urls.join("\n"));
    });

    const process_m3u8 = async (url) => {
        if (!url) {
            return;
        }
        try {
            const res = await fetch(url, { credentials: "include" });
            if (!res.ok) {
                throw new Error("HTTP " + res.status);
            }
            const text = await res.text();
            const parsed = vdhParseM3u8(text, res.url || url);
            if (parsed.variants.length > 0) {
                parsed.variants.sort((a, b) => b.bandwidth - a.bandwidth);
                const items = parsed.variants.map((v) => ({
                    url: v.url,
                    type: "video",
                    ext: "m3u8",
                    size: 0,
                    title: (vdhPageTitle || "video") + (v.resolution ? " (" + v.resolution + ")" : "")
                }));
                $('div#down').html(vdhRenderSubList("videos_list", items.map((i) => i.url), false));
            } else if (parsed.segments.length > 0) {
                const segUrls = parsed.segments.map((s) => s.url);
                $('div#down').html(vdhRenderSubList("videos_list", segUrls, true));
            } else {
                vdhToast(get_text("not_found", "Nothing found :("));
            }
        } catch (err) {
            vdhToast("Failed to read .m3u8: " + (err && err.message ? err.message : err));
        }
    };

    const tab = await getCurrentTab();
    vdhActiveTab = tab;
    const pageurl = tab && tab.url ? tab.url : "";
    vdhPageTitle = (tab && tab.title) ? tab.title : "";

    const restricted = isRestrictedUrl(pageurl);
    if (!restricted && pageurl && chrome.runtime && chrome.runtime.sendMessage) {
        await new Promise((resolve) => {
            chrome.runtime.sendMessage({ action: "setFetchReferer", pageUrl: pageurl }, function() {
                void chrome.runtime.lastError;
                resolve();
            });
        });
    }
    if (restricted) {
        $('div#down').html(
            "<div class='vdh-empty'>" +
            "<div class='vdh-empty-title'>" + vdhEscapeHtml(get_text('restricted_page_notice', "This page is not supported. Please open a normal web page (http/https) and reopen the extension.")) + "</div>" +
            "</div>"
        );
        $('button#rescan, button#links, button#pic').hide();
    } else if (tab && typeof tab.id === "number") {
        chrome.runtime.sendMessage({ action: "getCapturedMedia", tabId: tab.id }, function(resp) {
            if (chrome.runtime.lastError) {
                vdhRenderCurrentMedia();
                return;
            }
            if (resp && Array.isArray(resp.items) && resp.items.length > 0) {
                vdhAddMediaItems(resp.items);
            } else {
                vdhRenderCurrentMedia();
            }
        });
    } else {
        vdhRenderCurrentMedia();
    }

    $("#rescan").click(async function() {
        if (!vdhActiveTab || isRestrictedUrl(pageurl)) {
            return;
        }
        vdhMediaMap.clear();
        vdhChildPlaylistUrls.clear();
        vdhChildPlaylistPaths.clear();
        vdhHlsPeeked.clear();
        if (typeof window.vdhScanTab === "function") {
            await window.vdhScanTab(vdhActiveTab);
        }
        chrome.runtime.sendMessage({ action: "getCapturedMedia", tabId: vdhActiveTab.id }, function(resp) {
            if (!chrome.runtime.lastError && resp && Array.isArray(resp.items)) {
                vdhAddMediaItems(resp.items);
            }
            vdhRenderCurrentMedia();
        });
    });

    $("#vdh-btn-folder").click(function() {
        if (chrome && chrome.downloads && typeof chrome.downloads.showDefaultFolder === "function") {
            chrome.downloads.showDefaultFolder();
        }
    });

    $("#vdh-btn-clear").click(function() {
        vdhMediaMap.clear();
        vdhChildPlaylistUrls.clear();
        vdhChildPlaylistPaths.clear();
        vdhHlsPeeked.clear();
        vdhRenderCurrentMedia();
        if (vdhActiveTab && typeof vdhActiveTab.id === "number") {
            chrome.runtime.sendMessage({ action: "clearCapturedMedia", tabId: vdhActiveTab.id });
        }
    });

    $("#m3u8").click(function() {
        const the_m3u8_url = prompt(".m3u8 URL", m3u8_url || "https://");
        if (the_m3u8_url && the_m3u8_url.trim().startsWith("http")) {
            m3u8_url = the_m3u8_url.trim();
            saveSettings(false);
            vdhAddMediaItems([{ url: m3u8_url, type: "video", ext: "m3u8", size: 0 }]);
            vdhRenderCurrentMedia();
        }
    });

    $("#pic").click(function() {
        if (!pageurl || restricted) {
            return;
        }
        $.ajax({
            type: "GET",
            url: pageurl,
            success: function(data) {
                let tmp = [];
                const re = /<img\s[^>]*?src\s*=\s*['\"]([^'\"]*?)['\"][^>]*?>/ig;
                let found = re.exec(data);
                while (found != null) {
                    const raw = found[1];
                    if (raw && raw.length > 0 && !raw.startsWith("data:")) {
                        try {
                            tmp.push(new URL(raw, pageurl).href);
                        } catch (_e) {
                            // ignore invalid URL
                        }
                    }
                    found = re.exec(data);
                }
                if (tmp.length > 0) {
                    tmp = tmp.uniq();
                    $('div#down').html(vdhRenderSubList("images_list", tmp, true));
                } else {
                    vdhToast(get_text("not_found", "Nothing found :("));
                }
            }
        });
    });

    $("#links").click(function() {
        if (!pageurl || restricted) {
            return;
        }
        $.ajax({
            type: "GET",
            url: pageurl,
            success: function(data) {
                let tmp = [];
                const re = /(https?:\/\/(www\.)?[-a-zA-Z0-9@:%._\+~#=]{2,256}\.[a-z]{2,6}\b([-a-zA-Z0-9@:%_\+.~#?&\/\/=]*))/ig;
                let found = re.exec(data);
                while (found != null) {
                    const tmp_url = found[0];
                    if (tmp_url && tmp_url.length > 0) {
                        tmp.push(tmp_url);
                    }
                    found = re.exec(data);
                }
                if (tmp.length > 0) {
                    tmp = tmp.uniq();
                    $('div#down').html(vdhRenderSubList("links_list", tmp, false));
                } else {
                    vdhToast(get_text("not_found", "Nothing found :("));
                }
            }
        });
    });

    chrome.runtime.onMessage.addListener(function(request) {
        if (!request) {
            return;
        }
        if (request.action === "getSource") {
            try {
                const parsed = JSON.parse(request.source);
                const meta = request.meta || {};
                if (meta.poster && !vdhPagePoster) {
                    vdhPagePoster = meta.poster;
                }
                if (meta.duration && !vdhPageDuration) {
                    vdhPageDuration = meta.duration;
                }
                if (meta.videoRect && !vdhPageVideoRect) {
                    vdhPageVideoRect = meta.videoRect;
                }
                if (meta.title && !vdhPageTitle) {
                    vdhPageTitle = meta.title;
                }
                const urls = Array.isArray(parsed) ? parsed : (parsed ? [parsed] : []);
                const items = urls
                    .filter((u) => typeof u === "string" && u.trim().length > 0)
                    .map((u) => ({
                        url: u.trim(),
                        poster: meta.poster || vdhPagePoster || "",
                        title: meta.title || "",
                        duration: meta.duration || vdhPageDuration || 0
                    }));
                vdhAddMediaItems(items);
                if (vdhPageVideoRect && (!vdhPagePoster || !vdhPagePoster.startsWith("data:image/"))) {
                    vdhCaptureVideoThumb(false);
                }
            } catch (_e) {
                // ignore malformed JSON
            }
        } else if (request.action === "mediaCaptured" && vdhActiveTab && request.tabId === vdhActiveTab.id && request.item) {
            vdhAddMediaItems([request.item]);
        }
    });
}, false);
