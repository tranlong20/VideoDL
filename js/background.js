(async function() {
    "use strict";

    async function getTargetTab() {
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
        const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        return tab;
    }

    const canInjectIntoUrl = (url) => {
        if (!url || typeof url !== "string") {
            return false;
        }
        const u = url.toLowerCase();
        if (!(u.startsWith("http://") || u.startsWith("https://"))) {
            return false;
        }
        if (u.startsWith("https://chrome.google.com/webstore") || u.startsWith("https://chromewebstore.google.com")) {
            return false;
        }
        return true;
    };

    const injectScannerIntoTab = async (tab) => {
        if (!tab || tab.id == null || !canInjectIntoUrl(tab.url)) {
            return;
        }
        try {
            let checks = [];
            try {
                checks = await chrome.scripting.executeScript({
                    target: { tabId: tab.id, allFrames: true },
                    func: () => Boolean(globalThis.__vdh && globalThis.__vdh.ParseVideo)
                });
            } catch (_e) {
                checks = await chrome.scripting.executeScript({
                    target: { tabId: tab.id },
                    func: () => Boolean(globalThis.__vdh && globalThis.__vdh.ParseVideo)
                });
            }

            const uninitializedFrameIds = (checks || [])
                .filter((c) => !c.result && typeof c.frameId === "number")
                .map((c) => c.frameId);

            if (uninitializedFrameIds.length > 0) {
                await chrome.scripting.executeScript({
                    target: { tabId: tab.id, frameIds: uninitializedFrameIds },
                    files: ["./js/jquery-3.4.1.min.js", "./js/constants.js", "./js/functions.js", "./js/parsevideo.js"]
                });
            }

            try {
                await chrome.scripting.executeScript({
                    target: { tabId: tab.id, allFrames: true },
                    files: ["./js/getPagesSource.js"]
                });
            } catch (_e) {
                await chrome.scripting.executeScript({
                    target: { tabId: tab.id },
                    files: ["./js/getPagesSource.js"]
                });
            }
        } catch (err) {
            console.log("Scanner injection skipped:", err && err.message ? err.message : err);
        }
    };

    if (typeof window !== "undefined" && chrome && chrome.tabs && chrome.tabs.query && chrome.scripting && chrome.scripting.executeScript) {
        window.vdhScanTab = injectScannerIntoTab;
        const tab = await getTargetTab();
        await injectScannerIntoTab(tab);
    }

    if (chrome && chrome.runtime && chrome.runtime.onMessage) {
        chrome.runtime.onMessage.addListener(function(message) {
            if (message && message.type === "bglog") {
                console.log(message.obj);
            }
            return false;
        });
    }

    if (chrome && chrome.runtime && chrome.runtime.onInstalled) {
        chrome.runtime.onInstalled.addListener(function(details) {
            if (details.reason === "install") {
                console.log("onInstalled: VideoDL ready");
            } else if (details.reason === "update") {
                console.log("VideoDL updated");
            }
        });
    }
})();

// =====================================================================
// Service-worker-only features: passive network media sniffer,
// toolbar badge count, and right-click context menus.
// =====================================================================
if (typeof window === "undefined" && typeof chrome !== "undefined") {
    const MAX_CAPTURED_PER_TAB = 100;
    const capturedByTab = new Map();

    const VIDEO_EXTS = new Set(["mp4", "m4v", "webm", "mkv", "mov", "ogv", "flv", "3gp", "avi", "wmv", "m3u8", "mpd"]);
    const AUDIO_EXTS = new Set(["mp3", "m4a", "aac", "ogg", "oga", "opus", "flac", "wav"]);

    const MIME_TO_INFO = [
        { match: "mpegurl", type: "video", ext: "m3u8" },
        { match: "dash+xml", type: "video", ext: "mpd" },
        { match: "video/mp4", type: "video", ext: "mp4" },
        { match: "video/webm", type: "video", ext: "webm" },
        { match: "video/quicktime", type: "video", ext: "mov" },
        { match: "video/x-flv", type: "video", ext: "flv" },
        { match: "video/x-matroska", type: "video", ext: "mkv" },
        { match: "video/ogg", type: "video", ext: "ogv" },
        { match: "video/3gpp", type: "video", ext: "3gp" },
        { match: "video/x-msvideo", type: "video", ext: "avi" },
        { match: "audio/mpeg", type: "audio", ext: "mp3" },
        { match: "audio/mp4", type: "audio", ext: "m4a" },
        { match: "audio/aac", type: "audio", ext: "aac" },
        { match: "audio/ogg", type: "audio", ext: "ogg" },
        { match: "audio/webm", type: "audio", ext: "webm" },
        { match: "audio/flac", type: "audio", ext: "flac" },
        { match: "audio/wav", type: "audio", ext: "wav" },
        { match: "audio/x-wav", type: "audio", ext: "wav" }
    ];

    const getUrlExt = (url) => {
        if (!url || typeof url !== "string") {
            return "";
        }
        const clean = url.split(/[?#]/)[0];
        const slash = clean.lastIndexOf("/");
        const name = slash === -1 ? clean : clean.substring(slash + 1);
        const dot = name.lastIndexOf(".");
        if (dot === -1 || dot === name.length - 1) {
            return "";
        }
        return name.substring(dot + 1).toLowerCase();
    };

    const setBadge = (tabId, count) => {
        if (typeof tabId !== "number" || tabId < 0 || !chrome.action || !chrome.action.setBadgeText) {
            return;
        }
        try {
            chrome.action.setBadgeBackgroundColor({ color: "#d9534f" });
            chrome.action.setBadgeText({
                tabId: tabId,
                text: count > 0 ? String(count) : ""
            });
        } catch (_e) {
            // ignore closed tabs
        }
    };

    const persistTabMedia = (tabId, map) => {
        if (!chrome.storage || !chrome.storage.session) {
            return;
        }
        const key = "vdh_tab_" + tabId;
        const list = Array.from(map.values());
        try {
            if (list.length === 0) {
                chrome.storage.session.remove(key);
            } else {
                chrome.storage.session.set({ [key]: list });
            }
        } catch (_e) {
            // ignore storage errors
        }
    };

    const loadTabMedia = async (tabId) => {
        if (capturedByTab.has(tabId)) {
            return capturedByTab.get(tabId);
        }
        const map = new Map();
        if (chrome.storage && chrome.storage.session) {
            try {
                const key = "vdh_tab_" + tabId;
                const data = await chrome.storage.session.get(key);
                const list = data && Array.isArray(data[key]) ? data[key] : [];
                for (const item of list) {
                    if (item && item.url) {
                        map.set(item.url, item);
                    }
                }
            } catch (_e) {
                // ignore
            }
        }
        capturedByTab.set(tabId, map);
        return map;
    };

    const addCapturedMedia = async (tabId, item) => {
        if (typeof tabId !== "number" || tabId < 0 || !item || !item.url) {
            return;
        }
        const map = await loadTabMedia(tabId);
        const existing = map.get(item.url);
        if (existing) {
            const merged = {
                url: item.url,
                type: existing.type || item.type || "",
                ext: existing.ext || item.ext || "",
                size: existing.size || item.size || 0,
                filename: existing.filename || item.filename || "",
                poster: existing.poster || item.poster || "",
                title: existing.title || item.title || "",
                duration: existing.duration || item.duration || 0
            };
            map.set(item.url, merged);
            persistTabMedia(tabId, map);
            return;
        }
        if (map.size >= MAX_CAPTURED_PER_TAB) {
            const firstKey = map.keys().next().value;
            if (firstKey) {
                map.delete(firstKey);
            }
        }
        map.set(item.url, item);
        setBadge(tabId, map.size);
        persistTabMedia(tabId, map);

        try {
            const p = chrome.runtime.sendMessage({
                action: "mediaCaptured",
                tabId: tabId,
                item: item
            });
            if (p && typeof p.catch === "function") {
                p.catch(() => {});
            }
        } catch (_e) {
            // popup may not be open
        }
    };

    const parseContentDispositionFilename = (value) => {
        if (!value || typeof value !== "string") {
            return "";
        }
        const starMatch = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i.exec(value);
        if (starMatch && starMatch[1]) {
            try {
                return decodeURIComponent(starMatch[1].trim().replace(/^["']|["']$/g, ""));
            } catch (_e) {
                return starMatch[1].trim();
            }
        }
        const plainMatch = /filename\s*=\s*("([^"]+)"|([^;\r\n]+))/i.exec(value);
        if (plainMatch) {
            return (plainMatch[2] || plainMatch[3] || "").trim();
        }
        return "";
    };

    const classifyHeaders = (url, headers, reqType) => {
        const ext = getUrlExt(url);
        // Skip raw segment chunks (.ts / .m4s) so HLS playlists remain clean
        if (ext === "ts" || ext === "m4s") {
            return null;
        }

        let contentType = "";
        let contentLength = 0;
        let dispFilename = "";
        if (Array.isArray(headers)) {
            for (const h of headers) {
                if (!h || !h.name) {
                    continue;
                }
                const name = h.name.toLowerCase();
                if (name === "content-type" && h.value) {
                    contentType = h.value.split(";")[0].trim().toLowerCase();
                } else if (name === "content-length" && h.value) {
                    const n = parseInt(h.value, 10);
                    if (!isNaN(n) && n > 0) {
                        contentLength = n;
                    }
                } else if (name === "content-disposition" && h.value) {
                    dispFilename = parseContentDispositionFilename(h.value);
                }
            }
        }

        if (contentType === "video/mp2t") {
            return null;
        }

        for (const entry of MIME_TO_INFO) {
            if (contentType.includes(entry.match)) {
                return { url, type: entry.type, ext: ext || entry.ext, size: contentLength, filename: dispFilename };
            }
        }
        if (contentType.startsWith("video/")) {
            return { url, type: "video", ext: ext || "mp4", size: contentLength, filename: dispFilename };
        }
        if (contentType.startsWith("audio/")) {
            return { url, type: "audio", ext: ext || "mp3", size: contentLength, filename: dispFilename };
        }
        if (VIDEO_EXTS.has(ext)) {
            return { url, type: "video", ext: ext, size: contentLength, filename: dispFilename };
        }
        if (AUDIO_EXTS.has(ext)) {
            return { url, type: "audio", ext: ext, size: contentLength, filename: dispFilename };
        }
        if (reqType === "media" && !contentType.startsWith("image/") && !contentType.includes("text/")) {
            return { url, type: "video", ext: ext || "mp4", size: contentLength, filename: dispFilename };
        }
        return null;
    };

    if (chrome.webRequest && chrome.webRequest.onHeadersReceived) {
        chrome.webRequest.onHeadersReceived.addListener(
            function(details) {
                if (!details || details.tabId < 0 || !details.url) {
                    return;
                }
                if (!(details.url.startsWith("http://") || details.url.startsWith("https://"))) {
                    return;
                }
                if (details.statusCode && details.statusCode >= 400) {
                    return;
                }
                const info = classifyHeaders(details.url, details.responseHeaders, details.type);
                if (info) {
                    addCapturedMedia(details.tabId, info);
                }
            },
            { urls: ["http://*/*", "https://*/*"] },
            ["responseHeaders"]
        );
    }

    if (chrome.runtime && chrome.runtime.onMessage) {
        chrome.runtime.onMessage.addListener(function(message, sender, sendResponse) {
            if (!message) {
                return false;
            }
            if (message.action === "getSource" && sender && sender.tab && typeof sender.tab.id === "number") {
                try {
                    const parsed = JSON.parse(message.source);
                    const urls = Array.isArray(parsed) ? parsed : (parsed ? [parsed] : []);
                    const meta = message.meta || {};
                    for (const u of urls) {
                        if (typeof u === "string" && u.startsWith("http")) {
                            const ext = getUrlExt(u);
                            const type = AUDIO_EXTS.has(ext) ? "audio" : "video";
                            addCapturedMedia(sender.tab.id, {
                                url: u,
                                type,
                                ext,
                                size: 0,
                                poster: meta.poster || "",
                                title: meta.title || "",
                                duration: meta.duration || 0
                            });
                        }
                    }
                } catch (_e) {
                    // ignore invalid JSON
                }
                return false;
            }

            if (message.action === "removeCapturedItem" && typeof message.tabId === "number" && message.url) {
                loadTabMedia(message.tabId).then((map) => {
                    map.delete(message.url);
                    setBadge(message.tabId, map.size);
                    persistTabMedia(message.tabId, map);
                    sendResponse({ ok: true });
                });
                return true;
            }

            if (message.action === "getCapturedMedia" && typeof message.tabId === "number") {
                loadTabMedia(message.tabId).then((map) => {
                    sendResponse({ items: Array.from(map.values()) });
                });
                return true;
            }

            if (message.action === "clearCapturedMedia" && typeof message.tabId === "number") {
                capturedByTab.delete(message.tabId);
                if (chrome.storage && chrome.storage.session) {
                    chrome.storage.session.remove("vdh_tab_" + message.tabId);
                }
                setBadge(message.tabId, 0);
                sendResponse({ ok: true });
                return false;
            }

            if (message.action === "setFetchReferer" && message.pageUrl) {
                if (chrome.declarativeNetRequest && typeof chrome.declarativeNetRequest.updateSessionRules === "function") {
                    try {
                        const origin = new URL(message.pageUrl).origin;
                        chrome.declarativeNetRequest.updateSessionRules({
                            removeRuleIds: [9001],
                            addRules: [{
                                id: 9001,
                                priority: 1,
                                action: {
                                    type: "modifyHeaders",
                                    requestHeaders: [
                                        { header: "Referer", operation: "set", value: message.pageUrl },
                                        { header: "Origin", operation: "set", value: origin }
                                    ]
                                },
                                condition: {
                                    initiatorDomains: [chrome.runtime.id],
                                    urlFilter: "*",
                                    resourceTypes: ["xmlhttprequest", "other"]
                                }
                            }]
                        }, () => {
                            sendResponse({ ok: !chrome.runtime.lastError });
                        });
                        return true;
                    } catch (_e) {
                        sendResponse({ ok: false });
                        return false;
                    }
                }
                sendResponse({ ok: false });
                return false;
            }

            return false;
        });
    }

    if (chrome.tabs && chrome.tabs.onUpdated) {
        chrome.tabs.onUpdated.addListener(function(tabId, changeInfo) {
            if (changeInfo.status === "loading" && changeInfo.url) {
                capturedByTab.delete(tabId);
                if (chrome.storage && chrome.storage.session) {
                    chrome.storage.session.remove("vdh_tab_" + tabId);
                }
                setBadge(tabId, 0);
            }
        });
    }

    if (chrome.tabs && chrome.tabs.onRemoved) {
        chrome.tabs.onRemoved.addListener(function(tabId) {
            capturedByTab.delete(tabId);
            if (chrome.storage && chrome.storage.session) {
                chrome.storage.session.remove("vdh_tab_" + tabId);
            }
        });
    }

    // ---- Right-click context menus (100% local, no external rate-limited site) ----
    if (chrome.contextMenus) {
        const MENU_DOWNLOAD_MEDIA = "vdh_download_media";
        const MENU_PARSE_PAGE = "vdh_parse_page";

        const createMenus = () => {
            try {
                chrome.contextMenus.removeAll(function() {
                    chrome.contextMenus.create({
                        id: MENU_DOWNLOAD_MEDIA,
                        title: "Download this video / audio",
                        contexts: ["video", "audio"]
                    });
                    chrome.contextMenus.create({
                        id: MENU_PARSE_PAGE,
                        title: "Find videos on this page",
                        contexts: ["page", "frame", "link"]
                    });
                });
            } catch (_e) {
                // ignore
            }
        };

        if (chrome.runtime && chrome.runtime.onInstalled) {
            chrome.runtime.onInstalled.addListener(createMenus);
        }
        createMenus();

        if (chrome.contextMenus.onClicked) {
            chrome.contextMenus.onClicked.addListener(function(info, tab) {
                if (info.menuItemId === MENU_DOWNLOAD_MEDIA && info.srcUrl) {
                    if (chrome.downloads && chrome.downloads.download) {
                        chrome.downloads.download({ url: info.srcUrl });
                    }
                } else if (info.menuItemId === MENU_PARSE_PAGE) {
                    const tabId = tab && tab.id != null ? tab.id : "";
                    const openFallbackWindow = () => {
                        const popupUrl = chrome.runtime.getURL("main.html" + (tabId !== "" ? "?tabId=" + tabId : ""));
                        if (chrome.windows && chrome.windows.create) {
                            chrome.windows.create({ url: popupUrl, type: "popup", width: 840, height: 640 });
                        } else {
                            chrome.tabs.create({ url: popupUrl });
                        }
                    };
                    if (chrome.action && typeof chrome.action.openPopup === "function") {
                        const p = chrome.action.openPopup();
                        if (p && typeof p.catch === "function") {
                            p.catch(openFallbackWindow);
                        }
                    } else {
                        openFallbackWindow();
                    }
                }
            });
        }
    }
}
