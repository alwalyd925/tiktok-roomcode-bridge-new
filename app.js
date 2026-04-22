const express = require('express');
const cors = require('cors');

const app = express();

app.use(cors());
app.use(express.json({ limit: '1mb' }));

const PORT = process.env.PORT || 3000;
const API_SECRET = process.env.API_SECRET || 'roblox_tiktok_easy_bridge_v1';
const FLAG_COUNT = Number(process.env.FLAG_COUNT || 12);
const LIKE_THRESHOLD = Number(process.env.LIKE_THRESHOLD || 20);
const MAX_EVENTS_PER_ROOM = Number(process.env.MAX_EVENTS_PER_ROOM || 3000);
const INACTIVE_ROOM_MS = Number(process.env.INACTIVE_ROOM_MS || (1000 * 60 * 60 * 6));

const rooms = new Map();

function nowMs() {
  return Date.now();
}

function normalizeString(value) {
  return String(value || '').trim();
}

function normalizeRoomCode(roomCode) {
  return normalizeString(roomCode).toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 32);
}

function validFlagNumber(flagNumber) {
  return Number.isInteger(flagNumber) && flagNumber >= 1 && flagNumber <= FLAG_COUNT;
}

function normalizeUserId(body) {
  return String(body.userId || body.username || body.nickname || '').trim();
}

function getDisplayName(body) {
  return normalizeString(body.nickname) || normalizeString(body.username) || 'user';
}

function makeRoom(roomCode) {
  return {
    roomCode,
    createdAt: nowMs(),
    updatedAt: nowMs(),
    nextEventId: 1,
    events: [],
    userFlags: new Map(),
    likeBuckets: new Map(),
    followedUsers: new Set(),
  };
}

function getRoom(roomCode) {
  const normalized = normalizeRoomCode(roomCode);
  if (!normalized) return null;

  let room = rooms.get(normalized);
  if (!room) {
    room = makeRoom(normalized);
    rooms.set(normalized, room);
  }

  room.updatedAt = nowMs();
  return room;
}

function cleanupRooms() {
  const cutoff = nowMs() - INACTIVE_ROOM_MS;
  for (const [roomCode, room] of rooms.entries()) {
    if (room.updatedAt < cutoff) {
      rooms.delete(roomCode);
    }
  }
}

function pushEvent(room, event) {
  const finalEvent = {
    id: room.nextEventId++,
    ts: nowMs(),
    ...event,
  };

  room.events.push(finalEvent);
  if (room.events.length > MAX_EVENTS_PER_ROOM) {
    room.events.splice(0, room.events.length - MAX_EVENTS_PER_ROOM);
  }

  room.updatedAt = nowMs();
  return finalEvent;
}

function requireSecret(req, res) {
  const secret = normalizeString(req.body?.secret || req.query?.secret || req.headers['x-api-secret']);
  if (!secret || secret !== API_SECRET) {
    res.status(403).json({ ok: false, error: 'invalid_secret' });
    return false;
  }
  return true;
}

function getJoinedFlag(room, body) {
  const userId = normalizeUserId(body);
  if (!userId) return null;
  const flagNumber = room.userFlags.get(userId);
  if (!validFlagNumber(flagNumber)) return null;
  return flagNumber;
}

function handleJoinFlag(room, body) {
  const userId = normalizeUserId(body);
  if (!userId) {
    return { ok: false, error: 'missing_user' };
  }

  const raw = normalizeString(body.commandParams || body.flagNumber);
  const flagNumber = Number(raw);

  if (!validFlagNumber(flagNumber)) {
    return { ok: false, error: 'invalid_flag_number' };
  }

  room.userFlags.set(userId, flagNumber);
  room.updatedAt = nowMs();

  pushEvent(room, {
    type: 'joinFlag',
    flagNumber,
    userId,
    username: normalizeString(body.username),
    nickname: getDisplayName(body),
  });

  return { ok: true, flagNumber };
}

function handleFollow(room, body) {
  const userId = normalizeUserId(body);
  if (!userId) {
    return { ok: false, error: 'missing_user' };
  }

  if (room.followedUsers.has(userId)) {
    return { ok: true, skipped: 'already_follow_rewarded' };
  }

  const flagNumber = getJoinedFlag(room, body);
  if (!flagNumber) {
    return { ok: true, skipped: 'user_not_joined' };
  }

  room.followedUsers.add(userId);

  pushEvent(room, {
    type: 'follow',
    flagNumber,
    userId,
    username: normalizeString(body.username),
    nickname: getDisplayName(body),
  });

  return { ok: true, flagNumber };
}

function handleLikes(room, body) {
  const userId = normalizeUserId(body);
  if (!userId) {
    return { ok: false, error: 'missing_user' };
  }

  const flagNumber = getJoinedFlag(room, body);
  if (!flagNumber) {
    return { ok: true, skipped: 'user_not_joined' };
  }

  const batchLikes = Math.max(0, Math.floor(Number(body.likeCount || body.count || 0)));
  if (batchLikes <= 0) {
    return { ok: true, skipped: 'no_new_likes' };
  }

  const currentBucket = Number(room.likeBuckets.get(userId) || 0) + batchLikes;
  const likesToEmit = Math.floor(currentBucket / LIKE_THRESHOLD) * LIKE_THRESHOLD;
  const remainder = currentBucket % LIKE_THRESHOLD;

  room.likeBuckets.set(userId, remainder);

  if (likesToEmit <= 0) {
    return { ok: true, bufferedLikes: remainder };
  }

  pushEvent(room, {
    type: 'likes',
    flagNumber,
    likes: likesToEmit,
    userId,
    username: normalizeString(body.username),
    nickname: getDisplayName(body),
  });

  return { ok: true, flagNumber, emittedLikes: likesToEmit, remainder };
}

function handleGift(room, body) {
  const userId = normalizeUserId(body);
  if (!userId) {
    return { ok: false, error: 'missing_user' };
  }

  const flagNumber = getJoinedFlag(room, body);
  if (!flagNumber) {
    return { ok: true, skipped: 'user_not_joined' };
  }

  const coins = Math.floor(Number(body.coins || 0));
  if (coins <= 0) {
    return { ok: false, error: 'bad_coins' };
  }

  pushEvent(room, {
    type: 'gift',
    flagNumber,
    coins,
    giftId: normalizeString(body.giftId),
    giftName: normalizeString(body.giftName),
    repeatCount: Math.max(1, Math.floor(Number(body.repeatCount || 1))),
    userId,
    username: normalizeString(body.username),
    nickname: getDisplayName(body),
  });

  return { ok: true, flagNumber, coins };
}

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'tiktok-room-bridge',
    rooms: rooms.size,
    flagCount: FLAG_COUNT,
    likeThreshold: LIKE_THRESHOLD,
  });
});

app.get('/pair', (req, res) => {
  const roomCode = normalizeRoomCode(req.query.room || '');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(`<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>ربط غرفة تيك توك</title>
<style>
body{font-family:Arial,sans-serif;background:#0f172a;color:#fff;margin:0;padding:24px}
.card{max-width:720px;margin:0 auto;background:#111827;border-radius:16px;padding:24px}
h1{margin-top:0}
.code{background:#1f2937;padding:10px 14px;border-radius:12px;display:inline-block}
p{line-height:1.8}
</style>
</head>
<body>
<div class="card">
<h1>الغرفة جاهزة</h1>
<p>شغّل ملف <b>start_bridge.bat</b> على جهاز الستريمر، ثم أدخل كود الغرفة التالي:</p>
<p class="code">${roomCode || 'ROOMCODE'}</p>
<p>وتأكد أن <b>TikFinity</b> مفتوح ومربوط على نفس جهاز الستريمر وهو على LIVE.</p>
<p>هذه الصفحة لا تحتاج إدخال اسم المستخدم. الربط الحقيقي يتم من <b>TikFinity Local Bridge</b>.</p>
</div>
</body>
</html>`);
});

app.post('/api/streamerbot/event', (req, res) => {
  if (!requireSecret(req, res)) return;

  const roomCode = normalizeRoomCode(req.body.roomCode);
  if (!roomCode) {
    return res.status(400).json({ ok: false, error: 'missing_roomCode' });
  }

  const room = getRoom(roomCode);
  if (!room) {
    return res.status(400).json({ ok: false, error: 'bad_roomCode' });
  }

  const eventType = normalizeString(req.body.eventType).toLowerCase();
  let result;

  try {
    switch (eventType) {
      case 'joinflag':
        result = handleJoinFlag(room, req.body);
        break;
      case 'follow':
        result = handleFollow(room, req.body);
        break;
      case 'likes':
        result = handleLikes(room, req.body);
        break;
      case 'gift':
        result = handleGift(room, req.body);
        break;
      default:
        return res.status(400).json({ ok: false, error: 'unknown_eventType' });
    }

    return res.json({
      ok: true,
      roomCode,
      latestEventId: room.nextEventId - 1,
      eventsInRoom: room.events.length,
      result,
    });
  } catch (err) {
    console.error('event handling error:', err);
    return res.status(500).json({
      ok: false,
      error: String(err?.message || err),
    });
  }
});

app.get('/api/events', (req, res) => {
  if (!requireSecret(req, res)) return;

  const roomCode = normalizeRoomCode(req.query.roomCode);
  if (!roomCode) {
    return res.status(400).json({ ok: false, error: 'missing_roomCode' });
  }

  const room = getRoom(roomCode);
  if (!room) {
    return res.status(400).json({ ok: false, error: 'bad_roomCode' });
  }

  const lastEventId = Math.max(0, Math.floor(Number(req.query.lastEventId || 0)));
  const events = room.events.filter((event) => event.id > lastEventId);

  res.json({
    ok: true,
    roomCode,
    latestEventId: room.events.length ? room.events[room.events.length - 1].id : lastEventId,
    events,
  });
});

app.get('/', (_req, res) => {
  res.json({
    ok: true,
    service: 'tiktok-room-bridge',
    health: '/health',
    pair: '/pair?room=ROOM123',
  });
});

setInterval(cleanupRooms, 60 * 1000);

app.listen(PORT, () => {
  console.log(`TikTok room bridge listening on port ${PORT}`);
});