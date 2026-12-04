// Background Service Worker for Pathfinder: manages proxy configuration, lifecycle, and auto-failover.
(() => {
  "use strict";

  const STORAGE_KEY = "pathfinderSettings";

  function applyProxyConfig(config) {
    if (!config || !config.enableProxy || !config.proxyHost || !config.proxyPort) {
      chrome.proxy.settings.clear({ scope: "regular" }, () => {
        if (chrome.runtime.lastError) {}
      });
      return;
    }

    const host = String(config.proxyHost).trim();
    const port = parseInt(config.proxyPort, 10);
    const scheme = String(config.proxyScheme || "socks5").toLowerCase();
    const faceitOnly = config.proxyFaceitOnly !== false;

    // Standard PAC directives with automatic fallback to DIRECT on error
    let proxyDirective = "";
    if (scheme === "socks5") {
      proxyDirective = `SOCKS5 ${host}:${port}; SOCKS ${host}:${port}; DIRECT`;
    } else if (scheme === "https") {
      proxyDirective = `HTTPS ${host}:${port}; DIRECT`;
    } else {
      proxyDirective = `PROXY ${host}:${port}; DIRECT`;
    }

    // PAC script: routes FACEIT and check endpoints, falls back to DIRECT if unreachable
    let pacScript = "";
    if (faceitOnly) {
      pacScript = `
        function FindProxyForURL(url, host) {
          if (
            shExpMatch(host, "*.faceit.com") ||
            shExpMatch(host, "faceit.com") ||
            shExpMatch(host, "*.faceit-cdn.net") ||
            shExpMatch(host, "api.ipify.org") ||
            shExpMatch(host, "ipapi.co")
          ) {
            return "${proxyDirective}";
          }
          return "DIRECT";
        }
      `;
    } else {
      pacScript = `
        function FindProxyForURL(url, host) {
          return "${proxyDirective}";
        }
      `;
    }

    chrome.proxy.settings.set(
      {
        value: {
          mode: "pac_script",
          pacScript: {
            data: pacScript
          }
        },
        scope: "regular"
      },
      () => {
        if (chrome.runtime.lastError) {
          console.warn("Pathfinder Proxy Error:", chrome.runtime.lastError.message);
        }
      }
    );
  }

  // Automatic Failover: When proxy fails (e.g. net::ERR_TUNNEL_CONNECTION_FAILED),
  // instantly clear proxy to restore direct connection and prevent page breakage!
  if (chrome.proxy?.onProxyError) {
    chrome.proxy.onProxyError.addListener((details) => {
      console.warn("Pathfinder Proxy Error caught:", details?.error);
      chrome.proxy.settings.clear({ scope: "regular" }, () => {
        chrome.storage.local.get([STORAGE_KEY], (res) => {
          const cfg = res?.[STORAGE_KEY];
          if (cfg && cfg.enableProxy) {
            cfg.enableProxy = false;
            cfg.proxyFallbackActive = true;
            cfg.lastProxyError = details?.error || "ERR_PROXY_FAILED";
            chrome.storage.local.set({ [STORAGE_KEY]: cfg });

            // Notify open FACEIT tabs of the failover
            chrome.tabs.query({ url: "https://www.faceit.com/*" }, (tabs) => {
              for (const t of tabs) {
                if (t.id) {
                  chrome.tabs.sendMessage(t.id, {
                    type: "PATHFINDER_PROXY_FAILED",
                    error: details?.error || "ERR_TUNNEL_CONNECTION_FAILED"
                  }).catch(() => {});
                }
              }
            });
          }
        });
      });
    });
  }

  // Restore proxy state on startup or install
  chrome.runtime.onStartup.addListener(() => {
    chrome.storage.local.get([STORAGE_KEY], (res) => {
      if (res?.[STORAGE_KEY]) applyProxyConfig(res[STORAGE_KEY]);
    });
  });

  chrome.runtime.onInstalled.addListener(() => {
    chrome.storage.local.get([STORAGE_KEY], (res) => {
      if (res?.[STORAGE_KEY]) applyProxyConfig(res[STORAGE_KEY]);
    });
  });

  // Listen for storage changes
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes[STORAGE_KEY]) {
      applyProxyConfig(changes[STORAGE_KEY].newValue);
    }
  });

  const DISCORD_BOT_NAME = "Pathfinder";
  const DISCORD_BOT_AVATAR = "https://raw.githubusercontent.com/zloybik/Only-Vladivostok-Server-Faceit/main/pathfinder-upper.png";

  async function sendDiscordWebhook(url, payload) {
    if (!url || typeof url !== "string") return { ok: false, error: "Empty URL" };
    const cleanUrl = url.trim();
    if (!/^https:\/\/(canary\.|ptb\.)?discord\.com\/api\/webhooks\//i.test(cleanUrl)) {
      return { ok: false, error: "Invalid Discord Webhook URL" };
    }
    try {
      const bodyPayload = {
        username: DISCORD_BOT_NAME,
        avatar_url: DISCORD_BOT_AVATAR,
        allowed_mentions: {
          parse: ["users", "roles", "everyone"]
        },
        ...(payload || {})
      };
      const res = await fetch(cleanUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(bodyPayload)
      });
      if (res.ok || res.status === 204) {
        return { ok: true };
      }
      return { ok: false, error: `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  }

  const matchCache = new Map();
  async function fetchMatchDetails(matchId) {
    if (!matchId || typeof matchId !== "string") return null;
    if (matchCache.has(matchId)) {
      return matchCache.get(matchId);
    }
    try {
      // First check /match/v2/match/{id} (contains clientCustom.server.ip/port), fallback to /matches/{id}
      let res = await fetch(`https://api.faceit.com/match/v2/match/${matchId}`, {
        headers: { "Accept": "application/json" }
      });
      if (!res.ok) {
        res = await fetch(`https://api.faceit.com/match/v2/matches/${matchId}`, {
          headers: { "Accept": "application/json" }
        });
      }
      if (res.ok) {
        const json = await res.json();
        const data = json?.payload || json;
        if (data && (data.teams || data.clientCustom)) {
          matchCache.set(matchId, data);
          // Keep cache size bounded
          if (matchCache.size > 50) {
            const firstKey = matchCache.keys().next().value;
            matchCache.delete(firstKey);
          }
        }
        return data;
      }
    } catch {}
    return null;
  }

  // Discord Gateway WebSocket Manager for Real-Time Push (Zero HTTP Polling)
  let gatewayWs = null;
  let heartbeatTimer = null;
  let lastSequence = null;
  let activeGatewayChannel = null;
  let activeGatewayToken = null;

  function stopDiscordGateway() {
    activeGatewayChannel = null;
    activeGatewayToken = null;
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (gatewayWs) {
      try {
        gatewayWs.onclose = null;
        gatewayWs.onerror = null;
        gatewayWs.close(1000);
      } catch {}
      gatewayWs = null;
    }
    console.log("[Pathfinder Gateway] WebSocket stopped");
  }

  function startDiscordGateway(botToken, targetChannelId, allowedAuthorId) {
    if (!botToken || !targetChannelId) return;

    // Prevent reconnect loop if already connected or connecting
    if (gatewayWs && (gatewayWs.readyState === WebSocket.OPEN || gatewayWs.readyState === WebSocket.CONNECTING)) {
      if (activeGatewayChannel === targetChannelId && activeGatewayToken === botToken) {
        return;
      }
    }

    stopDiscordGateway();
    activeGatewayChannel = targetChannelId;
    activeGatewayToken = botToken;
    console.log(`[Pathfinder Gateway] Connecting WebSocket for channel ${targetChannelId}...`);

    try {
      gatewayWs = new WebSocket("wss://gateway.discord.gg/?v=10&encoding=json");

      gatewayWs.onopen = () => {
        console.log("%c[Pathfinder Gateway] Connected to Discord Gateway WebSocket!", "color: #4ade80; font-weight: bold;");
      };

      gatewayWs.onmessage = (event) => {
        try {
          const payload = JSON.parse(event.data);
          const { op, d, s, t } = payload;
          if (s !== null && s !== undefined) lastSequence = s;

          // Opcode 10: HELLO -> start heartbeats & IDENTIFY
          if (op === 10) {
            const interval = d.heartbeat_interval;
            if (heartbeatTimer) clearInterval(heartbeatTimer);
            heartbeatTimer = setInterval(() => {
              if (gatewayWs && gatewayWs.readyState === WebSocket.OPEN) {
                gatewayWs.send(JSON.stringify({ op: 1, d: lastSequence }));
              }
            }, interval);

            // Send IDENTIFY with Online presence and custom status
            // Intents: GUILDS (1) + GUILD_MESSAGES (512) + MESSAGE_CONTENT (32768) = 33281
            gatewayWs.send(JSON.stringify({
              op: 2,
              d: {
                token: botToken.trim(),
                intents: 33281,
                properties: {
                  os: "windows",
                  browser: "chrome",
                  device: "chrome"
                },
                presence: {
                  activities: [{
                    name: "FACEIT Team Chat",
                    type: 0
                  }],
                  status: "online",
                  afk: false
                }
              }
            }));
            console.log("%c[Pathfinder Gateway] Identified with Discord Gateway (Status: ONLINE)", "color: #4ade80; font-weight: bold;");
          }

          // Opcode 0: DISPATCH
          if (op === 0 && t === "MESSAGE_CREATE") {
            if (!d || d.channel_id !== targetChannelId) return;
            if (d.author?.bot) return;
            if (allowedAuthorId && d.author?.id !== allowedAuthorId) return;

            console.log("%c[Pathfinder Gateway] PUSH Message from Discord:", "color: #38bdf8; font-weight: bold;", d.content);
            chrome.tabs.query({ url: "*://*.faceit.com/*" }, (tabs) => {
              if (Array.isArray(tabs) && tabs.length > 0) {
                // Pick the room tab or active tab to prevent duplicate dispatch if multiple tabs are open
                const targetTab = tabs.find(t => t.active && t.url && t.url.includes("/room/")) ||
                                  tabs.find(t => t.url && t.url.includes("/room/")) ||
                                  tabs.find(t => t.active) ||
                                  tabs[0];
                if (targetTab?.id) {
                  chrome.tabs.sendMessage(targetTab.id, {
                    type: "PATHFINDER_INBOUND_GATEWAY_MSG",
                    message: d
                  }).catch(() => {});
                }
              }
            });
          }

          // Opcode 0: INTERACTION_CREATE (Discord Buttons / Veto Click)
          if (op === 0 && t === "INTERACTION_CREATE") {
            if (!d || d.channel_id !== targetChannelId) return;
            const customId = d.data?.custom_id || "";
            if (!customId.startsWith("veto_ban:")) return;

            console.log("%c[Pathfinder Gateway] VETO BUTTON CLICKED:", "color: #f43f5e; font-weight: bold;", customId);

            const parts = customId.split(":"); // ["veto_ban", matchId, phase, className, name]
            const targetName = parts[4] || parts[3] || "Map";

            // Acknowledge interaction to Discord immediately and update message
            fetch(`https://discord.com/api/v10/interactions/${d.id}/${d.token}/callback`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                type: 7, // UPDATE_MESSAGE
                data: {
                  content: `⏳ **[FACEIT Veto] ${targetName} をBAN中... / Banning ${targetName}...**`,
                  components: []
                }
              })
            }).catch(() => {});

            // Forward to active FACEIT room tab to click the DOM element via RePeek method
            chrome.tabs.query({ url: "*://*.faceit.com/*" }, (tabs) => {
              if (Array.isArray(tabs) && tabs.length > 0) {
                const targetTab = tabs.find(t => t.active && t.url && t.url.includes("/room/")) ||
                                  tabs.find(t => t.url && t.url.includes("/room/")) ||
                                  tabs[0];
                if (targetTab?.id) {
                  chrome.tabs.sendMessage(targetTab.id, {
                    type: "PATHFINDER_EXECUTE_VETO_BAN",
                    matchId: parts[1],
                    phase: parts[2],
                    className: parts[3],
                    name: targetName
                  }).catch(() => {});
                }
              }
            });
          }
        } catch (err) {
          console.warn("[Pathfinder Gateway] Error parsing WebSocket message:", err);
        }
      };

      gatewayWs.onclose = (e) => {
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        heartbeatTimer = null;
        gatewayWs = null;
        console.log(`[Pathfinder Gateway] WebSocket closed (code ${e.code})`);
      };

      gatewayWs.onerror = (err) => {
        console.warn("[Pathfinder Gateway] WebSocket error:", err);
      };
    } catch (e) {
      console.warn("[Pathfinder Gateway] Exception opening WebSocket:", e);
    }
  }

  // Ensure Discord API requests have proper User-Agent header via declarativeNetRequest
  // to avoid Cloudflare 40333 ("internal network error") edge block.
  function setupDiscordHeadersRule() {
    if (!chrome?.declarativeNetRequest) return;
    chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [9999],
      addRules: [
        {
          id: 9999,
          priority: 1,
          action: {
            type: "modifyHeaders",
            requestHeaders: [
              {
                header: "User-Agent",
                operation: "set",
                value: "DiscordBot (https://github.com/discord/discord-api-docs, 10.0.0)"
              }
            ]
          },
          condition: {
            urlFilter: "||discord.com/api",
            resourceTypes: ["xmlhttprequest"]
          }
        }
      ]
    }).catch(() => {});
  }
  setupDiscordHeadersRule();
  try {
    chrome.runtime.onInstalled.addListener(setupDiscordHeadersRule);
    chrome.runtime.onStartup.addListener(setupDiscordHeadersRule);
  } catch {}

  // Message listener for immediate update
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg?.type === "START_DISCORD_GATEWAY") {
      startDiscordGateway(msg.botToken, msg.channelId, msg.allowedAuthorId);
      sendResponse({ ok: true });
      return true;
    }
    if (msg?.type === "STOP_DISCORD_GATEWAY") {
      stopDiscordGateway();
      sendResponse({ ok: true });
      return true;
    }
    if (msg?.type === "APPLY_PROXY_CONFIG" && msg.config) {
      applyProxyConfig(msg.config);
      sendResponse({ ok: true });
    }
    if (msg?.type === "RESET_PROXY_DIRECT") {
      chrome.proxy.settings.clear({ scope: "regular" }, () => {
        sendResponse({ ok: true });
      });
      return true;
    }
    if (msg?.type === "SEND_DISCORD_WEBHOOK") {
      sendDiscordWebhook(msg.url, msg.payload).then((result) => {
        sendResponse(result);
      });
      return true;
    }
    if (msg?.type === "FETCH_MATCH_DETAILS" && msg.matchId) {
      fetchMatchDetails(msg.matchId).then((data) => {
        sendResponse({ ok: Boolean(data), data });
      });
      return true;
    }
    if (msg?.type === "FETCH_USER_SUMMARY" && Array.isArray(msg.ids)) {
      fetch("https://www.faceit.com/api/user-summary/v2/list", {
        method: "POST",
        headers: {
          "Accept": "application/json",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ ids: msg.ids })
      })
      .then((r) => r.json())
      .then((json) => sendResponse({ ok: true, payload: json?.payload || json || {} }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
      return true;
    }
    if (msg?.type === "TRANSLATE_CHAT_TEXT" && typeof msg.text === "string") {
      const targetLang = msg.targetLang === "en" ? "en" : "ja";
      const mapKey = typeof msg.mapName === "string" ? msg.mapName.toLowerCase().replace(/^de_/i, "").trim() : "";
      const cleanText = msg.text.replace(/^\s*\[Discord\]\s*/i, "").trim().slice(0, 500);
      if (!cleanText) {
        sendResponse({ ok: false, error: "Empty text" });
        return true;
      }
      if (!self.__pfTranslateCache) {
        self.__pfTranslateCache = new Map();
      }
      const cacheKey = `${targetLang}:${mapKey}:${cleanText}`;
      if (self.__pfTranslateCache.has(cacheKey)) {
        sendResponse({ ok: true, ...self.__pfTranslateCache.get(cacheKey) });
        return true;
      }

      // Normalize CS2 Russian callouts & slang (map-aware + global, Unicode escapes only)
      const mapCalloutRules = {
        dust2: [
          [/(?<![\u0400-\u04ff])(\u0432\u0435\u0440\u0445\u043d[\u044f\u044f\u0443\u044e\u0435\u0439]+\s+\u0442[\u0435\u0451]\u043c\u043a[\u0430\u0443\u0435\u0438]+)(?![\u0400-\u04ff])/gi, "Upper Tunnels"],
          [/(?<![\u0400-\u04ff])(\u043d\u0438\u0436\u043d[\u044f\u044f\u0443\u044e\u0435\u0439]+\s+\u0442[\u0435\u0451]\u043c\u043a[\u0430\u0443\u0435\u0438]+)(?![\u0400-\u04ff])/gi, "Lower Tunnels"],
          [/(?<![\u0400-\u04ff])(\u0434\u043b\u0438\u043d[\u0430\u0443\u0435\u044b]+)(?![\u0400-\u04ff])/gi, "A Long"],
          [/(?<![\u0400-\u04ff])(\u0437\u0438\u0433[\u0430\u0443\u0435\u0438]?)(?![\u0400-\u04ff])/gi, "A Short (Catwalk)"],
          [/(?<![\u0400-\u04ff])(\u0442[\u0435\u0451]\u043c\u043a[\u0430\u0443\u0435\u0438]+|\u0442\u0443\u043d+\u0435\u043b[\u044c\u044f\u044e\u0435]?|\u0442\u043e\u043d+\u0435\u043b[\u044c\u044f\u044e\u0435]?)(?![\u0400-\u04ff])/gi, "B Tunnels"],
          [/(?<![\u0400-\u04ff])(\u0438\u043a\u0441\u0431\u043e\u043a\u0441|\u043a\u043e\u0440\u043e\u0431\u043a[\u0430\u0443\u0435\u0438]?|\u043a\u043e\u0440\u043e\u0431)(?![\u0400-\u04ff])/gi, "Xbox"],
          [/(?<![\u0400-\u04ff])(\u0434\u0432\u0435\u0440[\u0438\u0435\u0439]+)(?![\u0400-\u04ff])/gi, "Mid Doors"],
          [/(?<![\u0400-\u04ff])(\u0433\u0443\u0441[\u044c\u044f\u044e\u0435]?)(?![\u0400-\u04ff])/gi, "Goose"],
          [/(?<![\u0400-\u04ff])(\u0442\u0430\u043d\u0446\u043f\u043e\u043b[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "B Car / Closet"],
          [/(?<![\u0400-\u04ff])(\u043c\u0430\u0448\u0438\u043d[\u0430\u0443\u0435]|\u0442\u0430\u0447\u043a[\u0430\u0443\u0435]|\u043a\u0430\u0440)(?![\u0400-\u04ff])/gi, "Car"],
          [/(?<![\u0400-\u04ff])(\u043f\u0430\u043b\u044c\u043c[\u0430\u0443\u0435])(?![\u0400-\u04ff])/gi, "Palm"],
          [/(?<![\u0400-\u04ff])(\u043f\u043b\u0430\u0442\u0444\u043e\u0440\u043c[\u0430\u0443\u0435]|\u043f\u043b\u0430\u0442\u043e)(?![\u0400-\u04ff])/gi, "B Platform"],
          [/(?<![\u0400-\u04ff])(\u044f\u043c[\u0430\u0443\u0435\u044b])(?![\u0400-\u04ff])/gi, "Long Pit"],
          [/(?<![\u0400-\u04ff])(\u043e\u043a\u043d[\u043e\u0430\u0443\u0435]+|\u043e\u043a\u043e\u0448\u043a[\u043e\u0430\u0443\u0435]+)(?![\u0400-\u04ff])/gi, "B Window"]
        ],
        mirage: [
          [/(?<![\u0400-\u04ff])(\u0442\u043e\u043f\s*\u043c\u0438\u0434[\u0430\u0443\u0435]?|\u0442\u0432|\u0442\u0435\u043b\u0435\u0432\u0438\u0437\u043e\u0440[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Top Mid"],
          [/(?<![\u0400-\u04ff])(\u043f\u043e\u0434\s+\u043e\u043a\u043d[\u043e\u0430\u0443\u0435]+|\u0430\u043d\u0434\u0435\u0440(\u043f\u0430\u0441+)?)(?![\u0400-\u04ff])/gi, "Underpass"],
          [/(?<![\u0400-\u04ff])(\u043e\u043a\u043d[\u043e\u0430\u0443\u0435]+|\u043e\u043a\u043e\u0448\u043a[\u043e\u0430\u0443\u0435]+|\u0432\u0438\u043d\u0434\u043e\u0443|\u0432\u0438\u043f)(?![\u0400-\u04ff])/gi, "Mid Window"],
          [/(?<![\u0400-\u04ff])(\u043a\u043e\u0432\u0440[\u044b\u0430\u0445]+|\u0430\u043f\u0430\u0440\u0442[\u044b\u0430\u0445]+|\u0430\u043f\u0441[\u044b\u0430\u0445]+)(?![\u0400-\u04ff])/gi, "B Apartments"],
          [/(?<![\u0400-\u04ff])(\u043f\u0430\u043b\u0430\u0441[\u0430\u0443\u0435]?|\u0434\u0432\u043e\u0440\u0435\u0446)(?![\u0400-\u04ff])/gi, "A Palace"],
          [/(?<![\u0400-\u04ff])(\u044f\u043c[\u0430\u0443\u0435\u044b])(?![\u0400-\u04ff])/gi, "A Ramp"],
          [/(?<![\u0400-\u04ff])(\u0434\u0436\u0430\u043d\u0433\u043b[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Jungle"],
          [/(?<![\u0400-\u04ff])(\u043b\u0435\u0441\u0442\u043d\u0438\u0446[\u0430\u0443\u0435]|\u0441\u0442\u0435\u0439\u0440\u0441)(?![\u0400-\u04ff])/gi, "Stairs"],
          [/(?<![\u0400-\u04ff])(\u043c\u0430\u0440\u043a\u0435\u0442[\u0430\u0443\u0435]?|\u043a\u0443\u0445\u043d[\u044f\u044e\u0435]|\u043c\u0430\u0433\u0430\u0437\u0438\u043d[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Market (Kitchen)"],
          [/(?<![\u0400-\u04ff])(\u0442\u0435\u0442\u0440\u0438\u0441[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Tetris"],
          [/(?<![\u0400-\u04ff])(\u0441[\u044d\u0435]\u043d\u0434\u0432\u0438\u0447[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Sandwich"],
          [/(?<![\u0400-\u04ff])(\u0444\u0430[\u0439\u0435]\u0440(\u0431\u043e\u043a\u0441)?[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Firebox"],
          [/(?<![\u0400-\u04ff])(\u043d\u0438\u043d\u0434\u0437[\u044f\u044e\u0435])(?![\u0400-\u04ff])/gi, "Ninja"],
          [/(?<![\u0400-\u04ff])(\u0442\u0440\u0438\u043f\u043b[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Triple Box"],
          [/(?<![\u0400-\u04ff])(\u0442\u0438\u043a\u0435\u0442[\u0430\u0443\u0435]?|\u0431\u0443\u0434\u043a[\u0430\u0443\u0435])(?![\u0400-\u04ff])/gi, "Ticket Booth"],
          [/(?<![\u0400-\u04ff])(\u043b\u0430\u0434+\u0435\u0440[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Ladder Room"],
          [/(?<![\u0400-\u04ff])(\u0437\u0438\u0433[\u0430\u0443\u0435\u0438]?)(?![\u0400-\u04ff])/gi, "B Short (Catwalk)"],
          [/(?<![\u0400-\u04ff])(\u0432[\u044d\u0435]\u043d|\u0444\u0443\u0440\u0433\u043e\u043d[\u0430\u0443\u0435]?|\u043c\u0430\u0448\u0438\u043d[\u0430\u0443\u0435]|\u0442\u0430\u0447\u043a[\u0430\u0443\u0435])(?![\u0400-\u04ff])/gi, "Van"],
          [/(?<![\u0400-\u04ff])(\u0444\u043e\u0440\u0435\u0441\u0442|\u0441\u043a\u0430\u043c\u0435\u0439\u043a[\u0430\u0443\u0435]|\u0431\u0435\u043d\u0447)(?![\u0400-\u04ff])/gi, "Bench"]
        ],
        nuke: [
          [/(?<![\u0400-\u04ff])(\u043f\u043e\u0434\s+\u0434\u0435\u0432\u044f\u0442\u043a[\u043e\u0430\u0443\u0435\u0439]+|\u0445[\u044d\u0435]\u043b+)(?![\u0400-\u04ff])/gi, "Hell"],
          [/(?<![\u0400-\u04ff])(\u0443\u043b\u0438\u0446[\u0430\u0443\u0435]|\u0430\u0443\u0442(\u0441\u0430\u0439\u0434)?)(?![\u0400-\u04ff])/gi, "Outside"],
          [/(?<![\u0400-\u04ff])(\u0440\u0430\u043c\u043f[\u0430\u0443\u0435])(?![\u0400-\u04ff])/gi, "Ramp"],
          [/(?<![\u0400-\u04ff])(\u0431\u0443\u0434\u043a[\u0430\u0443\u0435]|\u0445\u0430\u0442)(?![\u0400-\u04ff])/gi, "Hut"],
          [/(?<![\u0400-\u04ff])(\u0434\u0435\u0432\u044f\u0442\u043a[\u0430\u0443\u0435]|\u0445\u0435\u0432\u0435\u043d)(?![\u0400-\u04ff])/gi, "Heaven"],
          [/(?<![\u0400-\u04ff])(\u0441\u043a\u0440\u0438\u043f[\u0430\u0443\u0435]?|\u0441\u043a\u0432\u0438\u043a[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Squeaky"],
          [/(?<![\u0400-\u04ff])(\u0441\u0435\u043a\u0440\u0435\u0442[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Secret"],
          [/(?<![\u0400-\u04ff])(\u0433\u0430\u0440\u0430\u0436[\u0430\u0443\u0435]?|\u0430\u043d\u0433\u0430\u0440[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Garage"],
          [/(?<![\u0400-\u04ff])(\u043c[\u044d\u0435]\u0439\u043d[\u0430\u0443\u0435]?|\u043c\u0438\u043d\u0438)(?![\u0400-\u04ff])/gi, "Mini / Main"],
          [/(?<![\u0400-\u04ff])(\u0432\u0435\u043d\u0442[\u044b\u0430\u0443\u0435]?|\u0448\u0430\u0445\u0442[\u0430\u0443\u0435]|\u043b\u044e\u043a[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Vents"],
          [/(?<![\u0400-\u04ff])(\u0440\u0430\u0434\u0438\u043e)(?![\u0400-\u04ff])/gi, "Radio"],
          [/(?<![\u0400-\u04ff])(\u0442\u0440\u043e\u0444\u0438)(?![\u0400-\u04ff])/gi, "Trophy"],
          [/(?<![\u0400-\u04ff])(\u043a\u043e\u043d\u0442\u0440\u043e\u043b[\u044c\u044f\u044e\u0435]?|\u0430\u043a\u0432\u0430\u0440\u0438\u0443\u043c[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Control Room"],
          [/(?<![\u0400-\u04ff])(\u043b\u043e\u0431\u0431\u0438)(?![\u0400-\u04ff])/gi, "Lobby"],
          [/(?<![\u0400-\u04ff])(\u043a\u0440\u044b\u0448[\u0430\u0443\u0435])(?![\u0400-\u04ff])/gi, "Roof"],
          [/(?<![\u0400-\u04ff])(\u0441\u0438\u043b\u043e\u0441[\u0430\u0443\u0435]?|\u043c\u0430\u0440\u0448\u043c\u0435\u043b+\u043e\u0443|\u0441\u043a\u0430\u043b[\u0430\u0443\u0435])(?![\u0400-\u04ff])/gi, "Silo"],
          [/(?<![\u0400-\u04ff])(\u043a\u0440\u0430\u0441\u043d[\u044b\u0430\u044f\u043e\u0435\u0443\u0439]+|\u0440\u0435\u0434)(?![\u0400-\u04ff])/gi, "Red Box"],
          [/(?<![\u0400-\u04ff])(\u0441\u0438\u043d[\u0438\u044f\u044e\u0435\u043e\u0433\u0439]+|\u0431\u043b\u0443)(?![\u0400-\u04ff])/gi, "Blue Box"]
        ],
        ancient: [
          [/(?<![\u0400-\u04ff])(\u0441\u0432\u0435\u0442\u043b[\u044b\u0430\u044f\u0443\u043e\u0435\u0439\u043c]+)(?![\u0400-\u04ff])/gi, "B Long (Light)"],
          [/(?<![\u0400-\u04ff])(\u0442[\u0435\u0451]\u043c\u043d[\u044b\u0430\u044f\u0443\u043e\u0435\u0439\u043c]+|\u0442[\u0435\u0451]\u043c\u043a[\u0430\u0443\u0435\u0438]+|\u0434\u0430\u0440\u043a)(?![\u0400-\u04ff])/gi, "B Short / Cave (Dark)"],
          [/(?<![\u0400-\u04ff])(\u043f\u043e\u043d\u0447\u0438\u043a[\u0430\u0443\u0435\u0438]?|\u0431\u0443\u0431\u043b\u0438\u043a[\u0430\u0443\u0435\u0438]?|\u0434\u043e\u043d\u0430\u0442[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Donut"],
          [/(?<![\u0400-\u04ff])(\u043f\u0435\u0449\u0435\u0440[\u0430\u0443\u0435\u044b]|\u043a\u0435\u0439\u0432[\u0430\u0443\u0435]?|\u0447\u0438\u0442\u043a[\u0430\u0443\u0435])(?![\u0400-\u04ff])/gi, "Cave"],
          [/(?<![\u0400-\u04ff])(\u0445\u0440\u0430\u043c[\u0430\u0443\u0435]?|\u0442\u0435\u043c\u043f\u043b[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Temple"],
          [/(?<![\u0400-\u04ff])(\u044f\u0433\u0443\u0430\u0440[\u0430\u0443\u0435]?|\u0440\u0435\u0434|\u043a\u0440\u0430\u0441\u043d[\u0430\u044f\u0443\u044e\u0435\u0439]+)(?![\u0400-\u04ff])/gi, "Red Room (Jaguar)"],
          [/(?<![\u0400-\u04ff])(\u043c[\u044d\u0435]\u0439\u043d[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "A Main"],
          [/(?<![\u0400-\u04ff])(\u0432\u043e\u0434[\u0430\u0443\u0435\u044b]|\u0440\u0435\u043a[\u0430\u0443\u0435])(?![\u0400-\u04ff])/gi, "Water"],
          [/(?<![\u0400-\u04ff])(\u0440\u0430\u043c\u043f[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "B Ramp"],
          [/(?<![\u0400-\u04ff])(\u0430\u043b+\u0435[\u044f\u044e\u0435]|\u043f\u0435\u0440\u0435\u0443\u043b\u043e\u043a|\u043b\u0435\u0439\u043d)(?![\u0400-\u04ff])/gi, "Lane (B Short)"],
          [/(?<![\u0400-\u04ff])(\u043a\u0443\u0431[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Cubby / Alley"]
        ],
        inferno: [
          [/(?<![\u0400-\u04ff])(\u0432\u0442\u043e\u0440\u043e[\u0439\u0433\u043c\u0443]+\s+\u043c\u0438\u0434|\u0441\u0435\u043a\u043e\u043d\u0434[\u044b\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Second Mid"],
          [/(?<![\u0400-\u04ff])(\u043c\u0438\u043d\u0438\s*\u043f\u0438\u0442[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Mini Pit"],
          [/(?<![\u0400-\u04ff])(\u0431\u0430\u043d\u0430\u043d[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Banana"],
          [/(?<![\u0400-\u04ff])(\u043f\u0435\u0441\u043a[\u0438\u0430\u0445]+|\u043f\u0438\u0442[\u0430\u0443\u0435]?|\u044f\u043c[\u0430\u0443\u0435\u044b])(?![\u0400-\u04ff])/gi, "A Pit"],
          [/(?<![\u0400-\u04ff])(\u0431\u0438\u0431\u043b\u0438\u043e\u0442\u0435\u043a[\u0430\u0443\u0435]|\u043b\u0438\u0431[\u0430\u0443\u0435]|\u043a\u043d\u0438\u0433[\u0438\u0430\u0445]+)(?![\u0400-\u04ff])/gi, "Library"],
          [/(?<![\u0400-\u04ff])(\u0430\u0440\u043a[\u0430\u0443\u0435\u0438])(?![\u0400-\u04ff])/gi, "Arch"],
          [/(?<![\u0400-\u04ff])(\u0431\u043e\u0439\u043b\u0435\u0440[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Boiler"],
          [/(?<![\u0400-\u04ff])(\u0431\u0430\u043b\u043a\u043e\u043d[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Balcony"],
          [/(?<![\u0400-\u04ff])(\u043a\u043e\u0432\u0440[\u044b\u0430\u0445]+|\u0430\u043f\u0430\u0440\u0442[\u044b\u0430\u0445]+|\u0430\u043f\u0441[\u044b\u0430\u0445]+)(?![\u0400-\u04ff])/gi, "A Apartments"],
          [/(?<![\u0400-\u04ff])(\u0446\u0435\u0440\u043a\u043e\u0432[\u044c\u0438]|\u0446\u0435\u0440\u043a\u0432[\u0438\u0435]|\u0441\u0442\u0440\u043e\u0439\u043a[\u0430\u0443\u0435]|\u0440\u0443\u0438\u043d[\u044b\u0430\u0445]?|\u043a\u043e\u043d\u0441\u0442\u0440\u0430\u043a\u0448\u043d)(?![\u0400-\u04ff])/gi, "Church (Construction)"],
          [/(?<![\u0400-\u04ff])(\u0433\u0440\u043e\u0431[\u044b\u0430\u0445]+|\u043a\u043e\u0444+\u0438\u043d\u0441)(?![\u0400-\u04ff])/gi, "Coffins"],
          [/(?<![\u0400-\u04ff])(\u0444\u043e\u043d\u0442\u0430\u043d[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Fountain"],
          [/(?<![\u0400-\u04ff])(\u043d\u044c\u044e\u0431\u043e\u043a\u0441)(?![\u0400-\u04ff])/gi, "Newbox"],
          [/(?<![\u0400-\u04ff])(\u0434\u0440\u043e\u0432[\u0430\u0443\u0435]|\u0431\u0440[\u0435\u0451]\u0432\u043d[\u0430\u0443\u0435]|\u043c\u0430\u0448\u0438\u043d[\u0430\u0443\u0435]|\u0442\u0430\u0447\u043a[\u0430\u0443\u0435]|\u043a\u0430\u0440)(?![\u0400-\u04ff])/gi, "Car / Logs"],
          [/(?<![\u0400-\u04ff])(\u043c\u043e\u0442\u043e)(?![\u0400-\u04ff])/gi, "Moto"],
          [/(?<![\u0400-\u04ff])(\u043a\u0432\u0430\u0434[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Quad"],
          [/(?<![\u0400-\u04ff])(\u043a\u043b\u0430\u0434\u0431\u0438\u0449[\u0430\u0443\u0435]|\u0433\u0440\u0435\u0439\u0432)(?![\u0400-\u04ff])/gi, "Graveyard"]
        ],
        anubis: [
          [/(?<![\u0400-\u04ff])(\u0432\u043e\u0434[\u0430\u0443\u0435\u044b]|\u043a\u0430\u043d\u0430\u043b[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Water (Canal)"],
          [/(?<![\u0400-\u04ff])(\u0435\u0448\u043a[\u0430\u0443\u0435])(?![\u0400-\u04ff])/gi, "Connector (E-Box)"],
          [/(?<![\u0400-\u04ff])(\u0440\u0443\u0438\u043d[\u044b\u0430\u0445]?)(?![\u0400-\u04ff])/gi, "Ruins"],
          [/(?<![\u0400-\u04ff])(\u043c\u043e\u0441\u0442[\u0430\u0443\u0435]?|\u0431\u0440\u0438\u0434\u0436)(?![\u0400-\u04ff])/gi, "Bridge"],
          [/(?<![\u0400-\u04ff])(\u0434\u0432\u043e\u0440\u0435\u0446|\u043f\u0430\u043b\u0430\u0441[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Palace"],
          [/(?<![\u0400-\u04ff])(\u0442\u0435\u043c\u043f\u043b[\u0430\u0443\u0435]?|\u0445\u0440\u0430\u043c[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Temple"],
          [/(?<![\u0400-\u04ff])(\u043a\u0430\u043c\u0435\u0440[\u0430\u0443\u0435])(?![\u0400-\u04ff])/gi, "Camera"],
          [/(?<![\u0400-\u04ff])(\u0441\u0442\u0440\u0438\u0442|\u0443\u043b\u0438\u0446[\u0430\u0443\u0435])(?![\u0400-\u04ff])/gi, "Street"],
          [/(?<![\u0400-\u04ff])(\u043f\u043b\u0430\u0442\u043e)(?![\u0400-\u04ff])/gi, "Plateau"],
          [/(?<![\u0400-\u04ff])(\u043b\u043e\u0434\u043a[\u0430\u0443\u0435]|\u0431\u043e\u0430\u0442)(?![\u0400-\u04ff])/gi, "Boat"],
          [/(?<![\u0400-\u04ff])(\u043a\u043e\u043b\u043e\u043d+[\u0430\u0443\u0435]|\u043f\u0438\u043b+\u0430\u0440)(?![\u0400-\u04ff])/gi, "Pillar"],
          [/(?<![\u0400-\u04ff])(\u0445\u0435\u0432\u0435\u043d|\u0434\u0435\u0432\u044f\u0442\u043a[\u0430\u0443\u0435])(?![\u0400-\u04ff])/gi, "Heaven"],
          [/(?<![\u0400-\u04ff])(\u043c[\u044d\u0435]\u0439\u043d[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "A Main"]
        ],
        cache: [
          [/(?<![\u0400-\u04ff])(\u0433\u0430\u0440\u0430\u0436[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Garage"],
          [/(?<![\u0400-\u04ff])(\u043c[\u044d\u0435]\u0439\u043d[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "A Main"],
          [/(?<![\u0400-\u04ff])(\u0441\u043a\u0440\u0438\u043f[\u0430\u0443\u0435]?|\u0441\u043a\u0432\u0438\u043a[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Squeaky"],
          [/(?<![\u0400-\u04ff])(\u043f\u043e\u0433\u0440\u0443\u0437\u0447\u0438\u043a[\u0430\u0443\u0435]?|\u0444\u043e\u0440\u043a\u043b\u0438\u0444\u0442|\u043a\u0430\u0440[\u0430\u0443\u0435])(?![\u0400-\u04ff])/gi, "Forklift"],
          [/(?<![\u0400-\u04ff])(\u043a\u0432\u0430\u0434[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Quad"],
          [/(?<![\u0400-\u04ff])(\u043d\u0431\u043a)(?![\u0400-\u04ff])/gi, "NBK"],
          [/(?<![\u0400-\u04ff])(\u0434\u0435\u0432\u044f\u0442\u043a[\u0430\u0443\u0435]|\u0445\u0435\u0432\u0435\u043d)(?![\u0400-\u04ff])/gi, "Heaven"],
          [/(?<![\u0400-\u04ff])(\u0432\u0435\u043d\u0442[\u044b\u0430\u0443\u0435]?|\u0448\u0430\u0445\u0442[\u0430\u0443\u0435])(?![\u0400-\u04ff])/gi, "Vents"],
          [/(?<![\u0400-\u04ff])(\u0447\u0435\u043a\u0435\u0440[\u044b\u0430\u0443\u0435]?|\u0448\u0430\u0448\u043a[\u0438\u0430\u0445]+)(?![\u0400-\u04ff])/gi, "Checkers"],
          [/(?<![\u0400-\u04ff])(\u0431\u0435\u043b[\u044b\u0430\u044f\u0443\u043e\u0435\u0439]+|\u0432\u0430\u0439\u0442(\u0431\u043e\u043a\u0441)?)(?![\u0400-\u04ff])/gi, "Whitebox"],
          [/(?<![\u0400-\u04ff])(\u0431\u0443\u0441\u0442[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Mid Boost"],
          [/(?<![\u0400-\u04ff])(\u0441\u0430\u0440\u0430[\u0439\u044f\u044e\u0435]|\u0442\u043e\u043a\u0441\u0438\u043a|\u0441\u0430\u043d\u0440\u0443\u043c)(?![\u0400-\u04ff])/gi, "Sunroom / Toxic"],
          [/(?<![\u0400-\u04ff])(\u0442\u0440\u0430\u043a\u0442\u043e\u0440[\u0430\u0443\u0435]?|\u043c\u0430\u0448\u0438\u043d[\u0430\u0443\u0435])(?![\u0400-\u04ff])/gi, "Car"],
          [/(?<![\u0400-\u04ff])(\u0433\u0440\u0443\u0437\u043e\u0432\u0438\u043a[\u0430\u0443\u0435]?|\u0442\u0440\u0430\u043a)(?![\u0400-\u04ff])/gi, "Truck"],
          [/(?<![\u0400-\u04ff])(\u043f\u0435\u0441\u043a[\u0438\u0430\u0445]+)(?![\u0400-\u04ff])/gi, "Sandbags"]
        ],
        vertigo: [
          [/(?<![\u0400-\u04ff])(\u0440\u0430\u043c\u043f[\u0430\u0443\u0435])(?![\u0400-\u04ff])/gi, "A Ramp"],
          [/(?<![\u0400-\u04ff])(\u043b\u0435\u0441[\u0430\u0443\u0435]|\u0441\u043a\u0430\u0444+\u043e\u043b\u0434)(?![\u0400-\u04ff])/gi, "Scaffold"],
          [/(?<![\u0400-\u04ff])(\u043b\u0438\u0444\u0442[\u0430\u0443\u0435]?|[\u044d\u0435]\u043b\u0435\u0432\u0430\u0442\u043e\u0440)(?![\u0400-\u04ff])/gi, "Elevator"],
          [/(?<![\u0400-\u04ff])(\u0445\u0435\u0432\u0435\u043d|\u0434\u0435\u0432\u044f\u0442\u043a[\u0430\u0443\u0435])(?![\u0400-\u04ff])/gi, "Heaven"],
          [/(?<![\u0400-\u04ff])(\u0433\u0435\u043d\u0435\u0440\u0430\u0442\u043e\u0440[\u0430\u0443\u0435]?|\u0433\u0435\u043d[\u0430\u0443\u0435])(?![\u0400-\u04ff])/gi, "Generator"],
          [/(?<![\u0400-\u04ff])(\u043c\u0435\u0448\u043a[\u0438\u0430\u0445]+|\u043f\u0435\u0441\u043a[\u0438\u0430\u0445]+)(?![\u0400-\u04ff])/gi, "Sandbags"],
          [/(?<![\u0400-\u04ff])(\u0436[\u0435\u0451]\u043b\u0442[\u044b\u0430\u044f\u0443\u043e\u0435\u0439]+|\u0439\u0435\u043b+\u043e\u0443)(?![\u0400-\u04ff])/gi, "Yellow"],
          [/(?<![\u0400-\u04ff])(\u043b\u0435\u0441\u0442\u043d\u0438\u0446[\u0430\u0443\u0435]|\u0441\u0442\u0435\u0439\u0440\u0441)(?![\u0400-\u04ff])/gi, "B Stairs"],
          [/(?<![\u0400-\u04ff])([\u044d\u0435]\u043b\u0435\u043a\u0442\u0440\u0438\u043a[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Electric"],
          [/(?<![\u0400-\u04ff])(\u043a\u0440\u0430\u043d[\u044b\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Crane"],
          [/(?<![\u0400-\u04ff])(\u0441\u0430\u0439\u0434\u0432\u043e\u043a|\u0442\u0440\u043e\u0442\u0443\u0430\u0440[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Sidewalk"]
        ]
      };
      const globalCs2Rules = [
        [/(?<![\u0400-\u04ff])(\u043f\u043e\s+\u0440\u0435\u0441\u043f\u0435)(?![\u0400-\u04ff])/gi, targetLang === "ja" ? "スポーン位置に合わせて動く" : "play according to spawn position"],
          [/(?<![\u0400-\u04ff])(\u0431\u0435\u0437\s+\u043c\u0438\u043a\u0440[\u043e\u0430]?|\u043d\u0435\u0442\s+\u043c\u0438\u043a\u0440[\u043e\u0430]?)(?![\u0400-\u04ff])/gi, "no mic"],
          [/(?<![\u0400-\u04ff])(\u0444\u0443\u043b+\s*\u0431\u0430\u0439|\u0437\u0430\u043a\u0443\u043f[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "full buy"],
          [/(?<![\u0400-\u04ff])(\u0444\u0443\u043b+\s*\u0441\u0442\u0430\u043a)(?![\u0400-\u04ff])/gi, "full stack"],
          [/(?<![\u0400-\u04ff])(\u043d\u043e\u0436\u0435\u0432[\u043e\u0430\u044f\u044b\u0435\u0439]+|\u043d\u043e\u0436[\u0438\u0435\u0439]+)(?![\u0400-\u04ff])/gi, "knife round"],
          [/(?<![\u0400-\u04ff])(\u043f\u0438\u0441\u0442\u043e\u043b\u0435\u0442\u043a[\u0430\u0443\u0435])(?![\u0400-\u04ff])/gi, "pistol round"],
          [/(?<![\u0400-\u04ff])(\u0440\u0435\u0441\u043f[\u0430\u0443\u0435\u044b]?)(?![\u0400-\u04ff])/gi, "spawn"],
          [/(?<![\u0400-\u04ff])(\u0441\u0432\u0435\u0442\u043b[\u044b\u0430\u044f\u0443\u043e\u0435\u0439\u043c]+)(?![\u0400-\u04ff])/gi, "B Long (Light)"],
          [/(?<![\u0400-\u04ff])(\u0442[\u0435\u0451]\u043c\u043d[\u044b\u0430\u044f\u0443\u043e\u0435\u0439\u043c]+)(?![\u0400-\u04ff])/gi, "B Short / Cave (Dark)"],
          [/(?<![\u0400-\u04ff])(\u0442[\u0435\u0451]\u043c\u043a[\u0430\u0443\u0435\u0438]+)(?![\u0400-\u04ff])/gi, "B Tunnels / Dark"],
          [/(?<![\u0400-\u04ff])(\u043f\u043e\u043d\u0447\u0438\u043a[\u0430\u0443\u0435\u0438]?|\u0431\u0443\u0431\u043b\u0438\u043a[\u0430\u0443\u0435\u0438]?)(?![\u0400-\u04ff])/gi, "Donut"],
          [/(?<![\u0400-\u04ff])(\u043f\u0435\u0449\u0435\u0440[\u0430\u0443\u0435\u044b]|\u043a\u0435\u0439\u0432[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Cave"],
          [/(?<![\u0400-\u04ff])(\u043e\u043a\u043d[\u043e\u0430\u0443\u0435]+|\u043e\u043a\u043e\u0448\u043a[\u043e\u0430\u0443\u0435]+)(?![\u0400-\u04ff])/gi, "Window"],
          [/(?<![\u0400-\u04ff])(\u043a\u043e\u0432\u0440[\u044b\u0430\u0445]+|\u0430\u043f\u0430\u0440\u0442[\u044b\u0430\u0445]+|\u0430\u043f\u0441[\u044b\u0430\u0445]+)(?![\u0400-\u04ff])/gi, "Apartments"],
          [/(?<![\u0400-\u04ff])(\u043f\u0430\u043b\u0430\u0441[\u0430\u0443\u0435]?|\u0434\u0432\u043e\u0440\u0435\u0446)(?![\u0400-\u04ff])/gi, "Palace"],
          [/(?<![\u0400-\u04ff])(\u044f\u043c[\u0430\u0443\u0435\u044b])(?![\u0400-\u04ff])/gi, "Ramp / Pit"],
          [/(?<![\u0400-\u04ff])(\u0431\u0430\u043d\u0430\u043d[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Banana"],
          [/(?<![\u0400-\u04ff])(\u0430\u0440\u043a[\u0430\u0443\u0435\u0438])(?![\u0400-\u04ff])/gi, "Arch"],
          [/(?<![\u0400-\u04ff])(\u043f\u0435\u0441\u043a[\u0438\u0430\u0445]+)(?![\u0400-\u04ff])/gi, "Pit / Sandbags"],
          [/(?<![\u0400-\u04ff])(\u0437\u0438\u0433[\u0430\u0443\u0435\u0438]?)(?![\u0400-\u04ff])/gi, "Short / Catwalk"],
          [/(?<![\u0400-\u04ff])(\u0434\u043b\u0438\u043d[\u0430\u0443\u0435\u044b]+)(?![\u0400-\u04ff])/gi, "Long"],
          [/(?<![\u0400-\u04ff])(\u0443\u043b\u0438\u0446[\u0430\u0443\u0435])(?![\u0400-\u04ff])/gi, "Outside"],
          [/(?<![\u0400-\u04ff])(\u0434\u0435\u0432\u044f\u0442\u043a[\u0430\u0443\u0435])(?![\u0400-\u04ff])/gi, "Heaven"],
          [/(?<![\u0400-\u04ff])(\u0431\u0443\u0434\u043a[\u0430\u0443\u0435])(?![\u0400-\u04ff])/gi, "Hut"],
          [/(?<![\u0400-\u04ff])(\u0440\u0430\u043c\u043f[\u0430\u0443\u0435])(?![\u0400-\u04ff])/gi, "Ramp"],
          [/(?<![\u0400-\u04ff])(\u0430\u043d\u0434\u0435\u0440(\u043f\u0430\u0441+)?)(?![\u0400-\u04ff])/gi, "Underpass"],
          [/(?<![\u0400-\u04ff])(\u0434\u0436\u0430\u043d\u0433\u043b[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Jungle"],
          [/(?<![\u0400-\u04ff])(\u043c\u0430\u0440\u043a\u0435\u0442[\u0430\u0443\u0435]?|\u043a\u0443\u0445\u043d[\u044f\u044e\u0435])(?![\u0400-\u04ff])/gi, "Market"],
          [/(?<![\u0400-\u04ff])(\u0433\u0430\u0440\u0430\u0436[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Garage"],
          [/(?<![\u0400-\u04ff])(\u0448\u0430\u0445\u0442[\u0430\u0443\u0435]|\u0432\u0435\u043d\u0442[\u044b\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Vents"],
          [/(?<![\u0400-\u04ff])(\u0441\u043a\u0440\u0438\u043f[\u0430\u0443\u0435]?|\u0441\u043a\u0432\u0438\u043a[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Squeaky"],
          [/(?<![\u0400-\u04ff])(\u0447\u0435\u043a\u0435\u0440[\u044b\u0430\u0443\u0435]?|\u0448\u0430\u0448\u043a[\u0438\u0430\u0445]+)(?![\u0400-\u04ff])/gi, "Checkers"],
          [/(?<![\u0400-\u04ff])(\u043e\u043f\u043e\u0440\u043d\u0438\u043a[\u0430\u0443\u0435\u0438]?)(?![\u0400-\u04ff])/gi, "Anchor"],
          [/(?<![\u0400-\u04ff])(\u0445\u0435\u043b\u043f[\u0430\u0443\u0435])(?![\u0400-\u04ff])/gi, "Support / Rotate"],
          [/(?<![\u0400-\u04ff])(\u0440\u043e\u0442\u0435\u0439\u0442|\u0440\u043e\u0442\u0430\u0446\u0438[\u044f\u044e\u0438])(?![\u0400-\u04ff])/gi, "Rotate"],
          [/(?<![\u0400-\u04ff])(\u0440\u0430\u0437\u043c\u0435\u043d[\u044f\u0439\u0430\u0443\u0435]*)(?![\u0400-\u04ff])/gi, "trade"],
          [/(?<![\u0400-\u04ff])(\u043b\u044e\u0440\u043a(\u0435\u0440)?)(?![\u0400-\u04ff])/gi, "Lurk"],
          [/(?<![\u0400-\u04ff])([\u044d\u0435]\u043d\u0442\u0440\u0438)(?![\u0400-\u04ff])/gi, "Entry"],
          [/(?<![\u0400-\u04ff])(\u0430\u0432\u043f[\u0430\u0443]?|\u0430\u0432\u0438\u043a[\u0430\u0443]?)(?![\u0400-\u04ff])/gi, "AWP"],
          [/(?<![\u0400-\u04ff])(\u043a\u0430\u043b\u0430\u0448[\u0430\u0443]?|\u0430\u043a)(?![\u0400-\u04ff])/gi, "AK-47"],
          [/(?<![\u0400-\u04ff])([\u044d\u0435]?\u043c\u043a[\u0430\u0443\u0435])(?![\u0400-\u04ff])/gi, "M4"],
          [/(?<![\u0400-\u04ff])(\u0434\u0438\u0433\u043b[\u0430\u0443]?)(?![\u0400-\u04ff])/gi, "Deagle"],
          [/(?<![\u0400-\u04ff])(\u0444\u0430\u0440\u043c\u0438\u043b\u043a[\u0430\u0443\u0435]|\u043c\u043f9)(?![\u0400-\u04ff])/gi, "SMG"],
          [/(?<![\u0400-\u04ff])(\u0430\u0440\u043c\u043e\u0440[\u0430\u0443]?|\u0431\u0440\u043e\u043d[\u044f\u044e\u0438]|\u043a\u0435\u0432\u043b\u0430\u0440)(?![\u0400-\u04ff])/gi, "armor"],
          [/(?<![\u0400-\u04ff])(\u0434\u0435\u0444\u0443\u0437[\u0430\u044b]?|\u043a\u0438\u0442[\u044b\u0430]?|\u0449\u0438\u043f\u0446[\u044b\u0430]?)(?![\u0400-\u04ff])/gi, "defuse kit"],
          [/(?<![\u0400-\u04ff])(\u043f\u0430\u0447\u043a[\u0430\u0443\u0435]|\u0431\u043e\u043c\u0431[\u0430\u0443\u0435])(?![\u0400-\u04ff])/gi, "bomb"],
          [/(?<![\u0400-\u04ff])(\u0432\u0430\u043d\u0448\u043e\u0442|\u043b\u043e\u0443\s*\u0445\u043f|\u043a\u043e\u0446\u0430\u043d[\u044b\u0430\u044f\u043e\u0435\u0439]+)(?![\u0400-\u04ff])/gi, "low HP"],
          [/(?<![\u0400-\u04ff])(\u0445\u043f)(?![\u0400-\u04ff])/gi, "HP"],
          [/(?<![\u0400-\u04ff])(\u0432\u043e\u0439\u0441[\u0430\u0443]?|\u043c\u0438\u043a\u0440[\u043e\u0430]?|\u043c\u0438\u043a)(?![\u0400-\u04ff])/gi, "voice / mic"],
          [/(?<![\u0400-\u04ff])(\u0437\u0430\u043c\u0443\u0442\u0438\u043b|\u0432\s+\u043c\u0443\u0442\u0435|\u043c\u0443\u0442)(?![\u0400-\u04ff])/gi, "muted"],
          [/(?<![\u0400-\u04ff])(\u0442\u0430\u0439\u043c\u0430\u0443\u0442|\u043f\u0430\u0443\u0437[\u0430\u0443\u0435])(?![\u0400-\u04ff])/gi, "timeout"],
          [/(?<![\u0400-\u04ff])(\u0440\u0435\u043a\u043e\u043d+\u0435\u043a\u0442|\u043f\u0435\u0440\u0435\u0437\u0430\u0439\u0434[\u0443\u0435])(?![\u0400-\u04ff])/gi, "reconnect"],
          [/(?<![\u0400-\u04ff])(\u0434\u043e\u0434\u0436(\u0438\u0442\u0435)?)(?![\u0400-\u04ff])/gi, "dodge"],
          [/(?<![\u0400-\u04ff])(\u0441\u043c\u0443\u0440\u0444[\u0430\u044b]?)(?![\u0400-\u04ff])/gi, "smurf"],
          [/(?<![\u0400-\u04ff])(\u0447\u0438\u0442\u0435\u0440[\u0430\u044b]?|\u0441\u043e\u0444\u0442)(?![\u0400-\u04ff])/gi, "cheater"],
          [/(?<![\u0400-\u04ff])(\u0432\u0445)(?![\u0400-\u04ff])/gi, "wallhack"],
          [/(?<![\u0400-\u04ff])(\u043b\u043e\u0431+\u0438|\u043b\u043e\u0438)(?![\u0400-\u04ff])/gi, "lobby"],
          [/(?<![\u0400-\u04ff])(\u0441\u0442\u0430\u043a[\u0430\u0443]?|\u043f\u0430\u0442\u0438|\u043f\u0440\u0435\u043c\u0435\u0439\u0434)(?![\u0400-\u04ff])/gi, "party / stack"],
          [/(?<![\u0400-\u04ff])(\u0432\u043b\u0430\u0434\u0438\u043a[\u0430\u0443\u0435]?|\u0432\u043b\u0430\u0434\u0438\u0432\u043e\u0441\u0442\u043e\u043a[\u0430\u0443\u0435]?|\u0432\u0432\u043e)(?![\u0400-\u04ff])/gi, "Vladivostok"],
          [/(?<![\u0400-\u04ff])(\u043d\u043e\u0432\u043e\u0441\u0438\u0431[\u0430\u0443\u0435]?|\u043d\u0441\u043a)(?![\u0400-\u04ff])/gi, "Novosibirsk"],
          [/(?<![\u0400-\u04ff])(\u043a\u0430\u0437\u0430\u0445\u0441\u0442\u0430\u043d[\u0430\u0443\u0435]?|\u043a\u0437)(?![\u0400-\u04ff])/gi, "Kazakhstan"],
          [/(?<![\u0400-\u04ff])(\u0441\u0435\u0440\u0432(\u0435\u0440)?[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "server"],
          [/(?<![\u0400-\u04ff])(\u043f\u0438\u043d\u0433[\u0430\u0443]?)(?![\u0400-\u04ff])/gi, "ping"],
          [/(?<![\u0400-\u04ff])(\u043b\u0430\u0433[\u0438\u0430\u0435\u0442]+)(?![\u0400-\u04ff])/gi, "lag"],
          [/(?<![\u0400-\u04ff])(\u0444\u043f\u0441)(?![\u0400-\u04ff])/gi, "FPS"],
          [/(?<![\u0400-\u04ff])(\u0433\u043e\u0443?|\u043f\u043e\u0433\u043d\u0430\u043b\u0438)(?![\u0400-\u04ff])/gi, "let's go"],
          [/(?<![\u0400-\u04ff])(\u0438\u043d\u0444[\u0430\u0443\u044b\u0435])(?![\u0400-\u04ff])/gi, "info"],
          [/(?<![\u0400-\u04ff])(\u0434\u0435\u0444(\u043e\u043b\u0442)?)(?![\u0400-\u04ff])/gi, "default"],
          [/(?<![\u0400-\u04ff])(\u0440\u0430\u0448(\u0438\u043c)?)(?![\u0400-\u04ff])/gi, "rush"],
          [/(?<![\u0400-\u04ff])([\u044d\u0435]\u043a\u043e(\u043c\u0438\u043c)?)(?![\u0400-\u04ff])/gi, "eco"],
          [/(?<![\u0400-\u04ff])(\u0444\u043e\u0440\u0441(\u0438\u043c)?)(?![\u0400-\u04ff])/gi, "force buy"],
          [/(?<![\u0400-\u04ff])(\u0441\u0435\u0439\u0432(\u0438\u043c)?)(?![\u0400-\u04ff])/gi, "save"],
          [/(?<![\u0400-\u04ff])(\u0444\u0435\u0439\u043a)(?![\u0400-\u04ff])/gi, "fake"],
          [/(?<![\u0400-\u04ff])(\u0444\u043b\u0435\u0448(\u043a[\u0430\u0443\u0435])?)(?![\u0400-\u04ff])/gi, "flash"],
          [/(?<![\u0400-\u04ff])(\u0441\u043c\u043e\u043a|\u0434\u044b\u043c)(?![\u0400-\u04ff])/gi, "smoke"],
          [/(?<![\u0400-\u04ff])(\u043c\u043e\u043b\u0438\u043a|\u043c\u043e\u043b\u043e\u0442\u043e\u0432)(?![\u0400-\u04ff])/gi, "molotov"],
          [/(?<![\u0400-\u04ff])(\u0445\u0430\u0435(\u0448\u043a[\u0430\u0443\u0435])?)(?![\u0400-\u04ff])/gi, "HE grenade"],
          [/(?<![\u0400-\u04ff])(\u043a\u043e\u043d+\u0435\u043a\u0442\u043e\u0440|\u043a\u043e\u043d+)(?![\u0400-\u04ff])/gi, "Connector"],
          [/(?<![\u0400-\u04ff])(\u043c\u0438\u0434[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Mid"],
          [/(?<![\u0400-\u04ff])(\u0448\u043e\u0440\u0442[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Short"],
          [/(?<![\u0400-\u04ff])(\u043b\u043e\u043d\u0433[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Long"],
          [/(?<![\u0400-\u04ff])(\u043f\u043b[\u0435\u044d]\u043d\u0442[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Site"],
          [/(?<![\u0400-\u04ff])(\u043c\u0438\u0440\u0430\u0436(\u0438\u043a)?)(?![\u0400-\u04ff])/gi, "Mirage"],
          [/(?<![\u0400-\u04ff])(\u0438\u043d\u0444\u0435\u0440\u043d\u043e)(?![\u0400-\u04ff])/gi, "Inferno"],
          [/(?<![\u0400-\u04ff])(\u0434\u0430\u0441\u04422?)(?![\u0400-\u04ff])/gi, "Dust2"],
          [/(?<![\u0400-\u04ff])(\u043d\u044e\u043a)(?![\u0400-\u04ff])/gi, "Nuke"],
          [/(?<![\u0400-\u04ff])([\u044d\u0430]\u043d\u0448\u0435\u043d\u0442|[\u044d\u0430]\u043d\u0448\u0430\u043a[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "Ancient"],
          [/(?<![\u0400-\u04ff])(\u0430\u043d\u0443\u0431\u0438\u0441)(?![\u0400-\u04ff])/gi, "Anubis"],
          [/(?<![\u0400-\u04ff])(\u043a[\u044d\u0435]\u0448)(?![\u0400-\u04ff])/gi, "Cache"],
          [/(?<![\u0400-\u04ff])(\u0432\u0435\u0440\u0442\u0438\u0433\u043e)(?![\u0400-\u04ff])/gi, "Vertigo"],
          [/(?<![\u0400-\u04ff])(\u0442\u0440\u0435\u0439\u043d)(?![\u0400-\u04ff])/gi, "Train"],
          [/(?<![\u0400-\u04ff])(\u043e\u0432\u0435\u0440\u043f\u0430\u0441+)(?![\u0400-\u04ff])/gi, "Overpass"],
          [/(?<![\u0400-\u04ff])(\u0434\u0440\u043e\u043f(\u043d\u0438)?|\u0441\u043a\u0438\u043d\u044c)(?![\u0400-\u04ff])/gi, "drop"],
          [/(?<![\u0400-\u04ff])(\u043a\u044d\u043f)(?![\u0400-\u04ff])/gi, "captain"],
          [/(?<![\u0400-\u04ff])(\u043f\u0438\u043a(\u043d\u0438|\u0430\u0439))(?![\u0400-\u04ff])/gi, "pick"],
          [/(?<![\u0400-\u04ff])((\u0437\u0430)?\u0431\u0430\u043d\u044c)(?![\u0400-\u04ff])/gi, "ban"],
          [/(?<![\u0400-\u04ff])(\u0433\u043b\u0445\u0444)(?![\u0400-\u04ff])/gi, "GLHF"],
          [/(?<![\u0400-\u04ff])(\u0433\u0433)(?![\u0400-\u04ff])/gi, "GG"],
          [/(?<![\u0400-\u04ff])(\u043d\u0442)(?![\u0400-\u04ff])/gi, "nice try"],
          [/(?<![\u0400-\u04ff])(\u0430\u043d\u043b\u0430\u043a(\u0438)?)(?![\u0400-\u04ff])/gi, "unlucky"],
          [/(?<![\u0400-\u04ff])(\u043d\u0430\u0439\u0441|\u0445\u043e\u0440\u043e\u0448|\u043a\u0440\u0430\u0441\u0430\u0432[\u0430\u0447\u0438\u043a]*|\u0438\u043c\u0431\u0430)(?![\u0400-\u04ff])/gi, "nice"],
          [/(?<![\u0400-\u04ff])(\u0441\u043e\u0440+\u0438)(?![\u0400-\u04ff])/gi, "sorry"],
          [/(?<![\u0400-\u04ff])(\u0445\u0437)(?![\u0400-\u04ff])/gi, "I don't know"],
          [/(?<![\u0400-\u04ff])(\u043c\u0431)(?![\u0400-\u04ff])/gi, "maybe"],
          [/(?<![\u0400-\u04ff])(\u043a\u0440\u0447)(?![\u0400-\u04ff])/gi, "anyway"],
          [/(?<![\u0400-\u04ff])(\u0449\u0430\u0441?)(?![\u0400-\u04ff])/gi, "right now"],
          [/(?<![\u0400-\u04ff])(\u0441\u043f\u0441|\u0441\u044f\u0431)(?![\u0400-\u04ff])/gi, "thanks"],
          [/(?<![\u0400-\u04ff])(\u043f\u0436(\u043b\u0441\u0442)?|\u043f\u043b\u0438\u0437)(?![\u0400-\u04ff])/gi, "please"],
          [/(?<![\u0400-\u04ff])(\u043d\u0437)(?![\u0400-\u04ff])/gi, "no problem"],
          [/(?<![\u0400-\u04ff])(\u0447\u0435\u043b[\u0430\u0443\u0435\u0438]?|\u0442\u0438\u043f[\u0430\u0443]?)(?![\u0400-\u04ff])/gi, "bro"],
          [/(?<![\u0400-\u04ff])(\u043f\u043e\u0445|\u043f\u043e\u0444\u0438\u0433)(?![\u0400-\u04ff])/gi, "I don't care"],
          [/(?<![\u0400-\u04ff])(\u043d\u043e\u0440\u043c)(?![\u0400-\u04ff])/gi, "good"],
          [/(?<![\u0400-\u04ff])(\u0438\u0437\u0438)(?![\u0400-\u04ff])/gi, "easy"],
          [/(?<![\u0400-\u04ff])(\u0442\u0438\u043b\u044c\u0442[\u0430\u0443\u0435]?)(?![\u0400-\u04ff])/gi, "tilt"],
          [/(?<![\u0400-\u04ff])(\u043a\u0430\u0442\u043a[\u0430\u0443\u0435\u0438])(?![\u0400-\u04ff])/gi, "match"],
          [/(?<![\u0400-\u04ff])(\u043a\u0441\u0442\u0430)(?![\u0400-\u04ff])/gi, "by the way"],
          [/(?<![\u0400-\u04ff])(\u0437\u0430\u0431\u0435\u0439)(?![\u0400-\u04ff])/gi, "never mind"],
          [/(?<![\u0400-\u04ff])(\u0440\u0435\u0434\u0438)(?![\u0400-\u04ff])/gi, "ready"],
          [/(?<![\u0400-\u04ff])(\u043d\u0430\s+\u0431|\u0431)(?![\u0400-\u04ff])/gi, "B"],
          [/(?<![\u0400-\u04ff])(\u043d\u0430\s+\u0430)(?![\u0400-\u04ff])/gi, "on A"]
      ];
      let normalizedText = cleanText;
      if (mapKey && mapCalloutRules[mapKey]) {
        for (const [re, repl] of mapCalloutRules[mapKey]) {
          normalizedText = normalizedText.replace(re, repl);
        }
      }
      for (const [re, repl] of globalCs2Rules) {
        normalizedText = normalizedText.replace(re, repl);
      }

      // When translating to Japanese, convert English CS2 callouts to natural CS2JP katakana
      // so Google Translate doesn't turn "cave" into cavern or "mid" into generic middle.
      if (targetLang === "ja") {
        const enToJaCs2Terms = [
          [/\bB\s+Long\s*\(Light\)/gi, "Bロング(ライト)"],
          [/\bB\s+Short\s*\/\s*Cave\s*\(Dark\)/gi, "Bショート/ケイブ(ダーク)"],
          [/\bB\s+Tunnels\s*\/\s*Dark/gi, "Bトンネル(ダーク)"],
          [/\bWater\s*\(Canal\)/gi, "ウォーター(カナル)"],
          [/\bSupport\s*\/\s*Rotate/gi, "サポート/ローテート"],
          [/\bA\s+Short\s*\(Catwalk\)/gi, "Aショート(キャット)"],
          [/\bB\s+Short\s*\(Catwalk\)/gi, "Bショート(キャット)"],
          [/\bMarket\s*\(Kitchen\)/gi, "マーケット(キッチン)"],
          [/\bChurch\s*\(Construction\)/gi, "チャーチ"],
          [/\bRed\s+Room\s*\(Jaguar\)/gi, "レッドルーム(ジャガー)"],
          [/\b(a\s+long)\b/gi, "Aロング"],
          [/\b(b\s+long)\b/gi, "Bロング"],
          [/\b(a\s+short)\b/gi, "Aショート"],
          [/\b(b\s+short)\b/gi, "Bショート"],
          [/\b(a\s+main)\b/gi, "Aメイン"],
          [/\b(b\s+main)\b/gi, "Bメイン"],
          [/\b(a\s+ramp)\b/gi, "Aランプ"],
          [/\b(b\s+ramp)\b/gi, "Bランプ"],
          [/\b(a\s+palace)\b/gi, "Aパレス"],
          [/\b(a\s+pit)\b/gi, "Aピット"],
          [/\b(mid\s+window)\b/gi, "ミッドウィンドウ"],
          [/\b(b\s+window)\b/gi, "Bウィンドウ"],
          [/\b(b\s+apartments)\b/gi, "Bアパート"],
          [/\b(a\s+apartments)\b/gi, "Aアパート"],
          [/\b(second\s+mid)\b/gi, "セカンドミッド"],
          [/\b(mid\s+doors)\b/gi, "ミッドドア"],
          [/\b(red\s+room)\b/gi, "レッドルーム"],
          [/\b(control\s+room)\b/gi, "コントロール"],
          [/\b(ladder\s+room)\b/gi, "ラダー"],
          [/\b(ticket\s+booth)\b/gi, "チケット"],
          [/\b(triple\s+box)\b/gi, "トリプル"],
          [/\b(cave)\b/gi, "ケイブ"],
          [/\b(mid)\b/gi, "ミッド"],
          [/\b(window|wind)\b/gi, "ウィンドウ"],
          [/\b(connector|conn|con)\b/gi, "コネクター"],
          [/\b(donut|don)\b/gi, "ドーナツ"],
          [/\b(temple|temp)\b/gi, "テンプル"],
          [/\b(palace|pal)\b/gi, "パレス"],
          [/\b(apartments|apts|apps)\b/gi, "アパート"],
          [/\b(top\s+mid)\b/gi, "トップミッド"],
          [/\b(upper\s+tunnels)\b/gi, "アッパートンネル"],
          [/\b(lower\s+tunnels)\b/gi, "ロワートンネル"],
          [/\b(mini\s+pit)\b/gi, "ミニピット"],
          [/\b(b\s+platform)\b/gi, "Bプラトー"],
          [/\b(no\s+mic)\b/gi, "マイクなし"],
          [/\b(voice\s*\/\s*mic)\b/gi, "VC/マイク"],
          [/\b(knife\s+round)\b/gi, "ナイフラウンド"],
          [/\b(pistol\s+round)\b/gi, "ピストルラウンド"],
          [/\b(full\s+buy)\b/gi, "フルバイ"],
          [/\b(force\s+buy)\b/gi, "フォースバイ"],
          [/\b(defuse\s+kit)\b/gi, "解除キット"],
          [/\b(low\s+hp)\b/gi, "ローHP"],
          [/\b(full\s+stack)\b/gi, "フルパ"],
          [/\b(party\s*\/\s*stack)\b/gi, "パーティ"],
          [/\b(hell)\b/gi, "ヘル"],
          [/\b(silo)\b/gi, "サイロ"],
          [/\b(roof)\b/gi, "ルーフ"],
          [/\b(ninja)\b/gi, "ニンジャ"],
          [/\b(newbox)\b/gi, "ニューボックス"],
          [/\b(lane)\b/gi, "レーン"],
          [/\b(boat)\b/gi, "ボート"],
          [/\b(pillar)\b/gi, "ピラー"],
          [/\b(sunroom)\b/gi, "サンルーム"],
          [/\b(toxic)\b/gi, "トキシック"],
          [/\b(truck)\b/gi, "トラック"],
          [/\b(eco)\b/gi, "エコ"],
          [/\b(save)\b/gi, "セーブ"],
          [/\b(rush)\b/gi, "ラッシュ"],
          [/\b(default)\b/gi, "デフォルト"],
          [/\b(fake)\b/gi, "フェイク"],
          [/\b(drop)\b/gi, "ドロップ"],
          [/\b(flash)\b/gi, "フラッシュ"],
          [/\b(smoke)\b/gi, "スモーク"],
          [/\b(molotov|molly|molo)\b/gi, "モロトフ"],
          [/\b(boost)\b/gi, "ブースト"],
          [/\b(info)\b/gi, "インフォ"],
          [/\b(armor)\b/gi, "アーマー"],
          [/\b(smurf)\b/gi, "スマーフ"],
          [/\b(cheater)\b/gi, "チーター"],
          [/\b(wallhack)\b/gi, "ウォールハック"],
          [/\b(timeout)\b/gi, "タイムアウト"],
          [/\b(dodge)\b/gi, "ドッジ"],
          [/\b(lobby)\b/gi, "ロビー"],
          [/\b(tilt)\b/gi, "ティルト"],
          [/\b(ramp)\b/gi, "ランプ"],
          [/\b(short)\b/gi, "ショート"],
          [/\b(long)\b/gi, "ロング"],
          [/\b(catwalk|cat)\b/gi, "キャット"],
          [/\b(banana)\b/gi, "バナナ"],
          [/\b(pit)\b/gi, "ピット"],
          [/\b(arch)\b/gi, "アーチ"],
          [/\b(library)\b/gi, "ライブラリ"],
          [/\b(boiler)\b/gi, "ボイラー"],
          [/\b(balcony)\b/gi, "バルコニー"],
          [/\b(coffins)\b/gi, "コフィン"],
          [/\b(church)\b/gi, "チャーチ"],
          [/\b(fountain)\b/gi, "ファウンテン"],
          [/\b(graveyard)\b/gi, "グレイブヤード"],
          [/\b(underpass|under)\b/gi, "アンダーパス"],
          [/\b(jungle)\b/gi, "ジャングル"],
          [/\b(stairs)\b/gi, "ステアーズ"],
          [/\b(market)\b/gi, "マーケット"],
          [/\b(kitchen)\b/gi, "キッチン"],
          [/\b(tetris)\b/gi, "テトリス"],
          [/\b(sandwich)\b/gi, "サンドイッチ"],
          [/\b(firebox)\b/gi, "ファイアーボックス"],
          [/\b(outside)\b/gi, "アウトサイド"],
          [/\b(heaven)\b/gi, "ヘブン"],
          [/\b(hut)\b/gi, "ハット"],
          [/\b(squeaky)\b/gi, "スクイキー"],
          [/\b(secret)\b/gi, "シークレット"],
          [/\b(garage)\b/gi, "ガレージ"],
          [/\b(vents|vent)\b/gi, "ベント"],
          [/\b(tunnels|tunnel)\b/gi, "トンネル"],
          [/\b(checkers)\b/gi, "チェッカー"],
          [/\b(forklift)\b/gi, "フォークリフト"],
          [/\b(scaffold)\b/gi, "スキャフォールド"],
          [/\b(elevator)\b/gi, "エレベーター"],
          [/\b(sandbags)\b/gi, "サンドバッグ"],
          [/\b(anchor)\b/gi, "アンカー"],
          [/\b(lurk)\b/gi, "ラーク"],
          [/\b(entry)\b/gi, "エントリー"],
          [/\b(spawn)\b/gi, "スポーン"]
        ];
        for (const [re, repl] of enToJaCs2Terms) {
          normalizedText = normalizedText.replace(re, repl);
        }
        // If already fully localized to Japanese CS2 terms (no Cyrillic and no 2+ letter English words), return immediately
        if (!/[\u0400-\u04ff]/.test(normalizedText) && !/[a-zA-Z]{2,}/.test(normalizedText)) {
          const result = { translated: normalizedText, detectedLang: "cs2" };
          self.__pfTranslateCache.set(cacheKey, result);
          sendResponse({ ok: true, ...result });
          return true;
        }
      }

      const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(normalizedText)}`;
      fetch(url, { method: "GET" })
        .then((r) => {
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return r.json();
        })
        .then((json) => {
          const parts = Array.isArray(json?.[0]) ? json[0] : [];
          const translated = parts.map((p) => (Array.isArray(p) && typeof p[0] === "string" ? p[0] : "")).join("").trim();
          const detectedLang = typeof json?.[2] === "string" ? json[2] : "auto";
          if (!translated) {
            sendResponse({ ok: false, error: "Empty translation" });
            return;
          }
          const result = { translated, detectedLang };
          if (self.__pfTranslateCache.size > 500) {
            const firstKey = self.__pfTranslateCache.keys().next().value;
            self.__pfTranslateCache.delete(firstKey);
          }
          self.__pfTranslateCache.set(cacheKey, result);
          sendResponse({ ok: true, ...result });
        })
        .catch((err) => sendResponse({ ok: false, error: String(err) }));
      return true;
    }
    if (msg?.type === "FETCH_DISCORD_MESSAGES") {
      const channelId = msg.channelId;
      const botToken = msg.botToken;
      const limit = msg.limit || 3;
      if (!channelId || !botToken) {
        sendResponse({ ok: false, error: "Missing channelId or botToken" });
        return true;
      }
      fetch(`https://discord.com/api/v10/channels/${encodeURIComponent(channelId)}/messages?limit=${limit}`, {
        method: "GET",
        headers: {
          "Authorization": `Bot ${botToken.trim()}`
        }
      })
      .then(async (res) => {
        if (!res.ok) {
          const txt = await res.text();
          return sendResponse({ ok: false, status: res.status, error: txt });
        }
        const data = await res.json();
        sendResponse({ ok: true, data });
      })
      .catch((err) => {
        sendResponse({ ok: false, error: String(err) });
      });
      return true;
    }
    if (msg?.type === "ADD_DISCORD_REACTION") {
      const { channelId, messageId, emoji = "%E2%9C%85", botToken } = msg;
      if (!channelId || !messageId || !botToken) {
        sendResponse({ ok: false });
        return true;
      }
      fetch(`https://discord.com/api/v10/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/reactions/${emoji}/@me`, {
        method: "PUT",
        headers: {
          "Authorization": `Bot ${botToken.trim()}`
        }
      })
      .then((res) => sendResponse({ ok: res.ok }))
      .catch(() => sendResponse({ ok: false }));
      return true;
    }
    if (msg?.type === "TEST_DISCORD_BOT") {
      const { botToken, channelId } = msg;
      if (!botToken) {
        sendResponse({ ok: false, error: "Token is empty" });
        return true;
      }
      fetch("https://discord.com/api/v10/users/@me", {
        method: "GET",
        headers: {
          "Authorization": `Bot ${botToken.trim()}`
        }
      })
      .then(async (res) => {
        if (!res.ok) {
          const txt = await res.text();
          return sendResponse({ ok: false, status: res.status, error: "Bot Token 無効: " + txt });
        }
        const user = await res.json();

        // If channelId is provided, also verify bot has access to that channel!
        if (channelId && channelId.trim()) {
          try {
            const chRes = await fetch(`https://discord.com/api/v10/channels/${encodeURIComponent(channelId.trim())}/messages?limit=1`, {
              method: "GET",
              headers: {
                "Authorization": `Bot ${botToken.trim()}`
              }
            });
            if (!chRes.ok) {
              const chTxt = await chRes.text();
              let detail = `[HTTP ${chRes.status}] ${chTxt}`;
              if (chRes.status === 403) detail = `[HTTP 403: ${chTxt}] Bot lacks permissions in this channel / ボットのチャンネル権限が不足しています`;
              if (chRes.status === 404) detail = `[HTTP 404: ${chTxt}] Channel not found! Check Channel ID / チャンネルが見つかりません。Channel IDを確認してください`;
              return sendResponse({ ok: false, user, status: chRes.status, error: detail });
            }
          } catch (e) {
            return sendResponse({ ok: false, user, error: "Channel fetch error: " + String(e) });
          }
        }

        sendResponse({ ok: true, user });
      })
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
      return true;
    }
    if (msg?.type === "SEND_DISCORD_VETO_PROMPT") {
      sendDiscordVetoButtons(msg.channelId, msg.botToken, msg.matchId, msg.phase, msg.entities).then((res) => {
        sendResponse(res);
      });
      return true;
    }
    if (msg?.type === "SEND_DISCORD_BOT_MESSAGE") {
      fetch(`https://discord.com/api/v10/channels/${encodeURIComponent(msg.channelId.trim())}/messages`, {
        method: "POST",
        headers: {
          "Authorization": `Bot ${msg.botToken.trim()}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ content: msg.content })
      }).then(r => r.json()).then(res => sendResponse({ ok: true, res })).catch(e => sendResponse({ ok: false, error: String(e) }));
      return true;
    }
  });

  async function sendDiscordVetoButtons(channelId, botToken, matchId, phase, entities) {
    if (!channelId || !botToken || !Array.isArray(entities) || entities.length === 0) {
      return { ok: false, error: "Missing parameters or entities" };
    }
    try {
      const isMap = phase === "map";
      const title = isMap
        ? "🗺️ **[FACEIT Veto] マップBANの順番です！BANするマップを選択してください:**\n*It's your turn to ban! Select a map to ban:*"
        : "🌐 **[FACEIT Veto] サーバーBANの順番です！BANするサーバーを選択してください:**\n*It's your turn to ban! Select a server to ban:*";

      const rows = [];
      let currentRow = [];

      for (let i = 0; i < entities.length; i++) {
        const ent = entities[i];
        const rawName = ent.name || ent.class_name || "Unknown";
        const cleanName = rawName.replace(/^de_/i, "").toUpperCase();
        const className = ent.class_name || rawName.toLowerCase();

        currentRow.push({
          type: 2, // BUTTON
          style: 4, // DANGER (Red button for Ban)
          label: cleanName,
          custom_id: `veto_ban:${matchId}:${phase}:${className}:${cleanName}`
        });

        if (currentRow.length === 4 || i === entities.length - 1) {
          rows.push({
            type: 1, // ACTION_ROW
            components: currentRow
          });
          currentRow = [];
        }
      }

      const res = await fetch(`https://discord.com/api/v10/channels/${encodeURIComponent(channelId.trim())}/messages`, {
        method: "POST",
        headers: {
          "Authorization": `Bot ${botToken.trim()}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          content: title,
          components: rows
        })
      });

      if (res.ok) {
        const json = await res.json();
        return { ok: true, messageId: json?.id };
      }
      return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  }
})();
