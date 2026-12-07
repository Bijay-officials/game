const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const WebSocket = require('ws');
const { WebcastPushConnection } = require('tiktok-live-connector');

const PORT = process.env.PORT || 3000;
const TIKTOK_USERNAME = process.env.TIKTOK_USERNAME || 'aallencom';

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.static(__dirname));

app.get('/', (req, res) => {
  const publicIndex = path.join(__dirname, 'public', 'index.html');
  const rootIndex = path.join(__dirname, 'index.html');

  if (fs.existsSync(publicIndex)) {
    return res.sendFile(publicIndex);
  }
  if (fs.existsSync(rootIndex)) {
    return res.sendFile(rootIndex);
  }
  return res.status(404).send('index.html not found');
});

function broadcast(payload) {
  const msg = JSON.stringify(payload);
  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(msg);
    }
  });
}

// Track viewer team choices, gift streak counts, and like counters
const viewerTeamMap = new Map();
const giftStreakMap = new Map();
const likeCounterMap = new Map();

const MESSI_KEYWORDS = [
  'messi',
  'lionel',
  'lm10',
  'leo',
  'barca',
  'barcelona',
  'fcb',
  'argentina',
  'arg',
  'mesii',
  'mesi'
];

const RONALDO_KEYWORDS = [
  'ronaldo',
  'cristiano',
  'cr7',
  'siu',
  'siuuu',
  'suiii',
  'madrid',
  'realmadrid',
  'rm',
  'portugal',
  'por',
  'ronado',
  'rnldo'
];

const MESSI_GIFT_KEYWORDS = ['rose', 'heart me', 'donut', 'galaxy'];
const RONALDO_GIFT_KEYWORDS = ['finger heart', 'tiktok', 'love you', 'gg', 'ice cream', 'perfume'];

function detectTeamFromComment(text = '') {
  const lower = String(text).toLowerCase().trim();
  const tokens = lower.split(/[^a-z0-9]+/).filter(Boolean);

  const hasMessi =
    MESSI_KEYWORDS.some((kw) => tokens.includes(kw)) ||
    /\b(messi|lm10|barca|fcb|argentina)\b/i.test(lower);

  const hasRonaldo =
    RONALDO_KEYWORDS.some((kw) => tokens.includes(kw)) ||
    /\b(ronaldo|cr7|siu+|suii+|madrid|portugal)\b/i.test(lower);

  if (hasMessi && !hasRonaldo) return 'barca';
  if (hasRonaldo && !hasMessi) return 'madrid';
  return null;
}

function detectTeamFromGift(giftName = '', unitCoins = 1, repeatCount = 1) {
  const name = String(giftName).toLowerCase().trim();

  if (MESSI_GIFT_KEYWORDS.some((k) => name.includes(k))) {
    return 'barca';
  }
  if (RONALDO_GIFT_KEYWORDS.some((k) => name.includes(k))) {
    return 'madrid';
  }

  if (unitCoins === 1) {
    return name.includes('rose') ? 'barca' : 'madrid';
  }

  return (unitCoins * repeatCount) % 2 === 0 ? 'barca' : 'madrid';
}

function assignDefaultTeam(user = '') {
  let hash = 0;
  for (let i = 0; i < user.length; i++) {
    hash = user.charCodeAt(i) + ((hash << 5) - hash);
  }
  return Math.abs(hash) % 2 === 0 ? 'barca' : 'madrid';
}

function getAvatarUrl(data) {
  return (
    data?.profilePictureUrl ||
    data?.userDetails?.profilePictureUrl ||
    data?.sender?.profilePictureUrl ||
    ''
  );
}

let tiktokLive = null;
let isConnected = false;
let reconnectTimer = null;

function startTikTokConnector() {
  if (!TIKTOK_USERNAME) {
    console.log('No TIKTOK_USERNAME set. Running in local/WebSocket test mode.');
    return;
  }

  if (tiktokLive) {
    try {
      tiktokLive.disconnect();
    } catch (_) {}
  }

  tiktokLive = new WebcastPushConnection(TIKTOK_USERNAME, {
    processInitialData: false,
    enableExtendedGiftInfo: true,
    requestPollingIntervalMs: 800
  });

  tiktokLive
    .connect()
    .then((state) => {
      isConnected = true;
      console.log(`Connected to TikTok LIVE: @${TIKTOK_USERNAME} (roomId: ${state.roomId})`);
      broadcast({ type: 'status', connected: true, user: TIKTOK_USERNAME });
    })
    .catch((err) => {
      isConnected = false;
      console.warn('TikTok LIVE connect warning:', err?.message || err);
      broadcast({ type: 'status', connected: false, user: TIKTOK_USERNAME });
      scheduleReconnect();
    });

  // 1. Instant comment reaction
  tiktokLive.on('chat', (data) => {
    const user = data?.uniqueId || data?.nickname || 'Viewer';
    const commentText = data?.comment || '';
    const avatar = getAvatarUrl(data);
    const team = detectTeamFromComment(commentText);

    console.log(`[CHAT] @${user}: "${commentText}" -> team=${team || 'none'}`);

    if (team) {
      viewerTeamMap.set(user, team);
      broadcast({
        type: 'spawn',
        team,
        vehicle: 'bus',
        user,
        avatar,
        coins: 0
      });
    }
  });

  // 2. Instant gift streak tick reaction (no waiting for streak end)
  tiktokLive.on('gift', (data) => {
    const user = data?.uniqueId || data?.nickname || 'Viewer';
    const avatar = getAvatarUrl(data);
    const giftId = data?.giftId || data?.gift?.id || 'gift';
    const repeatCount = Number(data?.repeatCount || 1);
    const unitCoins = Number(data?.diamondCount || data?.gift?.diamond_count || 1);
    const giftName = String(data?.giftName || data?.gift?.name || '');

    const streakKey = `${user}:${giftId}`;
    const prevRepeat = giftStreakMap.get(streakKey) || 0;

    let deltaRepeat = repeatCount;
    if (data?.giftType === 1) {
      if (data?.repeatEnd) {
        deltaRepeat = Math.max(0, repeatCount - prevRepeat);
        giftStreakMap.delete(streakKey);
      } else {
        deltaRepeat = Math.max(1, repeatCount - prevRepeat);
        giftStreakMap.set(streakKey, repeatCount);
      }
    } else {
      giftStreakMap.delete(streakKey);
    }

    if (deltaRepeat <= 0) return;

    const deltaCoins = unitCoins * deltaRepeat;

    let team = viewerTeamMap.get(user);
    if (!team) {
      team = detectTeamFromGift(giftName, unitCoins, repeatCount);
      viewerTeamMap.set(user, team);
    }

    let vehicle = 'bus';
    if (deltaCoins >= 100) vehicle = 'boss';
    else if (deltaCoins >= 30) vehicle = 'mega';

    broadcast({
      type: 'spawn',
      team,
      vehicle,
      user,
      avatar,
      coins: deltaCoins
    });
  });

  // 3. Instant like reaction (every 15 likes spawns a bus, even for new viewers)
  tiktokLive.on('like', (data) => {
    const user = data?.uniqueId || data?.nickname || 'Viewer';
    const avatar = getAvatarUrl(data);
    const incomingLikes = Number(data?.likeCount || 1);

    let team = viewerTeamMap.get(user);
    if (!team) {
      team = assignDefaultTeam(user);
      viewerTeamMap.set(user, team);
    }

    const prev = likeCounterMap.get(user) || 0;
    const next = prev + incomingLikes;
    const triggers = Math.floor(next / 15);
    likeCounterMap.set(user, next % 15);

    for (let i = 0; i < triggers; i++) {
      broadcast({
        type: 'spawn',
        team,
        vehicle: 'bus',
        user,
        avatar,
        coins: 0
      });
    }
  });

  tiktokLive.on('disconnected', () => {
    isConnected = false;
    broadcast({ type: 'status', connected: false, user: TIKTOK_USERNAME });
    scheduleReconnect();
  });

  tiktokLive.on('streamEnd', () => {
    isConnected = false;
    broadcast({ type: 'status', connected: false, user: TIKTOK_USERNAME });
    scheduleReconnect();
  });

  tiktokLive.on('error', (err) => {
    console.warn('TikTok LIVE socket error:', err?.message || err);
  });
}

function scheduleReconnect() {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    if (!isConnected) {
      startTikTokConnector();
    }
  }, 10000);
}

wss.on('connection', (ws) => {
  ws.send(JSON.stringify({
    type: 'status',
    connected: isConnected,
    user: TIKTOK_USERNAME
  }));

  ws.on('message', (raw) => {
    try {
      const parsed = JSON.parse(raw.toString());
      if (parsed?.type === 'spawn') {
        broadcast(parsed);
      }
    } catch (_) {}
  });
});

app.get('/health', (req, res) => {
  res.status(200).json({ ok: true, connected: isConnected, user: TIKTOK_USERNAME });
});

server.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
  startTikTokConnector();
});