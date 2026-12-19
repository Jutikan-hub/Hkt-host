const MEMORY_STORE = new Map();

const CORS_HEADERS = {
  "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-HKT-Token",
  "Access-Control-Max-Age": "86400"
};

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "*";
  const allowed = String(env.ALLOWED_ORIGINS || "*")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const allowOrigin =
    allowed.includes("*") || allowed.includes(origin) ? origin : allowed[0] || "*";

  return {
    ...CORS_HEADERS,
    "Access-Control-Allow-Origin": allowOrigin,
    Vary: "Origin"
  };
}

function json(data, status, request, env) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders(request, env)
    }
  });
}

async function kvGet(env, key) {
  if (env.HKT_KV) {
    return await env.HKT_KV.get(key, { type: "json" });
  }
  return MEMORY_STORE.get(key) || null;
}

async function kvPut(env, key, value, ttlSeconds) {
  if (env.HKT_KV) {
    const opts = ttlSeconds ? { expirationTtl: ttlSeconds } : undefined;
    await env.HKT_KV.put(key, JSON.stringify(value), opts);
    return;
  }
  MEMORY_STORE.set(key, value);
}

function emptyRoom(roomId) {
  return {
    room: roomId,
    updatedAt: new Date().toISOString(),
    map: {
      serverId: "SAE-TH-01",
      activeEvent: "Normal Sky",
      spawnRate: 1.0,
      alertLevel: "Low",
      cycleSeconds: 300
    },
    zones: [],
    eggs: [],
    items: [],
    accounts: [],
    recentDrops: [],
    events: []
  };
}

function mergeRoom(current, payload, pcName) {
  const next = {
    ...current,
    updatedAt: new Date().toISOString(),
    map: { ...current.map, ...(payload.map || {}) }
  };

  if (Array.isArray(payload.zones)) {
    const map = new Map((next.zones || []).map((z) => [z.id || z.name, z]));
    for (const z of payload.zones) {
      if (z && z.name) map.set(z.id || z.name, { ...(map.get(z.id || z.name) || {}), ...z });
    }
    next.zones = [...map.values()];
  }

  if (Array.isArray(payload.eggs)) {
    const map = new Map((next.eggs || []).map((e) => [e.name, e]));
    for (const e of payload.eggs) {
      if (!e || !e.name) continue;
      const prev = map.get(e.name) || { name: e.name, rarity: e.rarity || "Common", qty: 0 };
      const qty =
        e.add != null ? Number(prev.qty || 0) + Number(e.add) : Number(e.qty ?? prev.qty ?? 0);
      map.set(e.name, {
        ...prev,
        ...e,
        qty,
        obtainedAt: new Date().toLocaleTimeString("th-TH", { hour12: false })
      });
    }
    next.eggs = [...map.values()];
  }

  if (Array.isArray(payload.items)) {
    const map = new Map((next.items || []).map((i) => [i.name, i]));
    for (const it of payload.items) {
      if (!it || !it.name) continue;
      const prev = map.get(it.name) || { name: it.name, cat: it.cat || "Boosters", qty: 0 };
      const qty =
        it.add != null ? Number(prev.qty || 0) + Number(it.add) : Number(it.qty ?? prev.qty ?? 0);
      map.set(it.name, { ...prev, ...it, qty });
    }
    next.items = [...map.values()];
  }

  if (Array.isArray(payload.accounts)) {
    const map = new Map((next.accounts || []).map((a) => [a.user, a]));
    for (const a of payload.accounts) {
      if (!a || !a.user) continue;
      const prev = map.get(a.user) || {
        owner: "stayyoungforever",
        pc: a.pc || pcName,
        user: a.user,
        coins: 0,
        stolen: 0,
        runs: 0,
        items: 0,
        zone: "Forest",
        state: "Running",
        status: "online"
      };
      map.set(a.user, {
        ...prev,
        ...a,
        pc: a.pc || prev.pc || pcName,
        coins:
          a.coinsAdd != null
            ? Number(prev.coins || 0) + Number(a.coinsAdd)
            : Number(a.coins ?? prev.coins ?? 0),
        stolen:
          a.stolenAdd != null
            ? Number(prev.stolen || 0) + Number(a.stolenAdd)
            : Number(a.stolen ?? prev.stolen ?? 0),
        runs:
          a.runsAdd != null
            ? Number(prev.runs || 0) + Number(a.runsAdd)
            : Number(a.runs ?? prev.runs ?? 0),
        items:
          a.itemsAdd != null
            ? Number(prev.items || 0) + Number(a.itemsAdd)
            : Number(a.items ?? prev.items ?? 0),
        lastHeartbeatTs: Date.now(),
        lastSync: "just now"
      });
    }
    next.accounts = [...map.values()];
  }

  if (Array.isArray(payload.recentDrops)) {
    next.recentDrops = [...payload.recentDrops, ...(next.recentDrops || [])].slice(0, 100);
  }

  if (Array.isArray(payload.events)) {
    next.events = [...payload.events, ...(next.events || [])].slice(0, 100);
  }

  return next;
}

function authorized(request, env) {
  if (!env.TELEMETRY_TOKEN) return true;
  const xToken = request.headers.get("X-HKT-Token") || "";
  const auth = request.headers.get("Authorization") || "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  return xToken === env.TELEMETRY_TOKEN || bearer === env.TELEMETRY_TOKEN;
}

async function authStart(request, url, env) {
  if (!env.DISCORD_CLIENT_ID) {
    return json({ error: "Missing DISCORD_CLIENT_ID" }, 500, request, env);
  }
  const redirectUri =
    env.DISCORD_REDIRECT_URI || `${url.origin}/backend/auth/discord/callback`;
  const requiredRole = url.searchParams.get("required_role") || "host";
  const room = url.searchParams.get("room") || "HKT-MAIN";
  const returnTo = url.searchParams.get("return_to") || env.DASHBOARD_URL || "/";

  const state = btoa(JSON.stringify({ requiredRole, room, returnTo, ts: Date.now() }));
  const params = new URLSearchParams({
    client_id: env.DISCORD_CLIENT_ID,
    response_type: "code",
    redirect_uri: redirectUri,
    scope: "identify guilds.members.read",
    state
  });

  return Response.redirect(`https://discord.com/oauth2/authorize?${params.toString()}`, 302);
}

async function authCallback(url, env) {
  const code = url.searchParams.get("code");
  const stateRaw = url.searchParams.get("state") || "";
  let meta = { requiredRole: "host", room: "HKT-MAIN", returnTo: env.DASHBOARD_URL || "/" };

  try {
    meta = { ...meta, ...JSON.parse(atob(stateRaw)) };
  } catch (_) {}

  if (!code) {
    return Response.redirect(`${meta.returnTo}#auth=error&reason=missing_code`, 302);
  }

  const redirectUri =
    env.DISCORD_REDIRECT_URI || `${url.origin}/backend/auth/discord/callback`;

  const tokenRes = await fetch("https://discord.com/api/v10/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.DISCORD_CLIENT_ID,
      client_secret: env.DISCORD_CLIENT_SECRET,
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri
    })
  });

  if (!tokenRes.ok) {
    return Response.redirect(`${meta.returnTo}#auth=error&reason=token_exchange`, 302);
  }

  const tokenData = await tokenRes.json();
  const userRes = await fetch("https://discord.com/api/v10/users/@me", {
    headers: { Authorization: `Bearer ${tokenData.access_token}` }
  });
  const user = await userRes.json();

  let role = "guest";
  if (env.DISCORD_GUILD_ID && env.DISCORD_BOT_TOKEN) {
    const memberRes = await fetch(
      `https://discord.com/api/v10/guilds/${env.DISCORD_GUILD_ID}/members/${user.id}`,
      { headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` } }
    );
    if (memberRes.ok) {
      const member = await memberRes.json();
      const roles = new Set(member.roles || []);
      if (env.DISCORD_ADMIN_ROLE_ID && roles.has(env.DISCORD_ADMIN_ROLE_ID)) {
        role = "admin";
      } else if (env.DISCORD_HOST_ROLE_ID && roles.has(env.DISCORD_HOST_ROLE_ID)) {
        role = "host";
      }
    }
  }

  const session = crypto.randomUUID();
  await kvPut(
    env,
    `session:${session}`,
    { userId: user.id, username: user.username, role, room: meta.room, createdAt: Date.now() },
    43200
  );

  const hash = new URLSearchParams({
    auth: "ok",
    role,
    user: user.username || "discord_user",
    room: meta.room || "HKT-MAIN",
    session
  });

  return Response.redirect(`${meta.returnTo.split("#")[0]}#${hash.toString()}`, 302);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }

    if (path === "/api/health" && request.method === "GET") {
      return json({ ok: true, service: "HKT.HOST Worker", ts: Date.now() }, 200, request, env);
    }

    if (path === "/backend/auth/discord" && request.method === "GET") {
      return authStart(request, url, env);
    }

    if (path === "/backend/auth/discord/callback" && request.method === "GET") {
      return authCallback(url, env);
    }

    if (path === "/api/sae/ingest" && request.method === "POST") {
      if (!authorized(request, env)) {
        return json({ error: "Unauthorized" }, 401, request, env);
      }
      let body;
      try {
        body = await request.json();
      } catch (_) {
        return json({ error: "Invalid JSON" }, 400, request, env);
      }
      const room =
        String(body.room || url.searchParams.get("room") || "HKT-MAIN")
          .toUpperCase()
          .replace(/[^A-Z0-9_-]/g, "") || "HKT-MAIN";
      const pc = String(body.pc || "PC-001");
      const current = (await kvGet(env, `room:${room}`)) || emptyRoom(room);
      const updated = mergeRoom(current, body.payload || body, pc);
      await kvPut(env, `room:${room}`, updated);
      return json({ ok: true, room, updatedAt: updated.updatedAt }, 200, request, env);
    }

    const roomMatch = path.match(/^\/api\/rooms\/([A-Za-z0-9_-]+)\/state$/);
    if (roomMatch && request.method === "GET") {
      const room = roomMatch[1].toUpperCase();
      const state = (await kvGet(env, `room:${room}`)) || emptyRoom(room);
      return json(state, 200, request, env);
    }

    if (path === "/api/sae/live" && request.method === "GET") {
      const room = (url.searchParams.get("room") || "HKT-MAIN").toUpperCase();
      const state = (await kvGet(env, `room:${room}`)) || emptyRoom(room);
      return json(state, 200, request, env);
    }

    if (path === "/api/spectator/create" && request.method === "POST") {
      if (!authorized(request, env)) {
        return json({ error: "Unauthorized" }, 401, request, env);
      }
      const body = await request.json().catch(() => ({}));
      const token = "sp_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
      const ttlMap = { "1h": 3600, "24h": 86400, "7d": 604800 };
      const ttl = ttlMap[body.exp] || null;
      await kvPut(
        env,
        `spectator:${token}`,
        {
          room: (body.room || "HKT-MAIN").toUpperCase(),
          gameId: body.gameId || "steal-an-egg",
          user: body.user || "",
          hidePc: body.hidePc !== false,
          liveDrops: body.liveDrops !== false,
          createdAt: Date.now()
        },
        ttl
      );
      return json({ ok: true, token }, 200, request, env);
    }

    const specMatch = path.match(/^\/api\/spectator\/([A-Za-z0-9_-]+)$/);
    if (specMatch && request.method === "GET") {
      const token = specMatch[1];
      const share = await kvGet(env, `spectator:${token}`);
      if (!share) {
        return json({ error: "Invalid or expired token" }, 404, request, env);
      }
      const state = (await kvGet(env, `room:${share.room}`)) || emptyRoom(share.room);
      const account = (state.accounts || []).find((a) => a.user === share.user) || null;
      const drops = share.liveDrops
        ? (state.recentDrops || []).filter((d) => d.user === share.user).slice(0, 30)
        : [];
      return json(
        {
          readOnly: true,
          gameId: share.gameId,
          account: account ? { ...account, pc: share.hidePc ? "HIDDEN" : account.pc } : null,
          recentDrops: drops,
          updatedAt: state.updatedAt
        },
        200,
        request,
        env
      );
    }

    return json({ error: "Not Found" }, 404, request, env);
  }
};
