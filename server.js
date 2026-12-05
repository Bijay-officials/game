const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const { WebcastPushConnection } = require('tiktok-live-connector');

const PORT = process.env.PORT || 3000;
const TIKTOK_USERNAME = process.env.TIKTOK_USERNAME || 'aallencom';

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(express.static('public'));

function broadcast(payload) {
  const msg = JSON.stringify(payload);
  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(msg);
    }
  });
}

// Track viewer team choices (comment locks or switches team; comment-free gifts use gift/coin split)
const viewerTeamMap = new Map();
const likeCounterMap = new Map();

// Keywords to detect Messi vs Ronaldo from comments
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

// Comment-free gift split keywords
const MESSI_GIFT_KEYWORDS = ['rose', 'heart me', 'donut', 'galaxy'];
const RONALDO_GIFT_KEYWORDS = ['finger heart', 'tiktok', 'love you', 'gg', 'ice cream', 'perfume'];

function detectTeamFromComment(text = '') {
  const lower = String(text).toLowerCase();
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

  // Same 1-coin tier rule: Rose -> Messi, other same-coin gift -> Ronaldo
  if (unitCoins === 1) {
    return name.includes('rose') ? 'barca' : 'madrid';
  }

  return (unitCoins * repeatCount) % 2 === 0 ? 'barca' : 'madrid';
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

  tiktokLive = new WebcastPushConnection(TIKTOK_USERNAME, {
    processInitialData: false,
    enableExtendedGiftInfo: true,
    requestPollingIntervalMs: 1200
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

  tiktokLive.on('chat', (data) => {
    const user = data?.uniqueId || data?.nickname || 'Viewer';
    const avatar = getAvatarUrl(data);
    const team = detectTeamFromComment(data?.comment || '');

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

  tiktokLive.on('gift', (data) => {
    // Wait for streak completion so rapid streak ticks don't cause lag
    if (data?.giftType === 1 && !data?.repeatEnd) return;

    const user = data?.uniqueId || data?.nickname || 'Viewer';
    const avatar = getAvatarUrl(data);
    const repeatCount = Number(data?.repeatCount || 1);
    const unitCoins = Number(data?.diamondCount || data?.gift?.diamond_count || 1);
    const totalCoins = unitCoins * repeatCount;
    const giftName = String(data?.giftName || data?.gift?.name || '');

    // If user commented a team earlier, use that team; otherwise split by gift/coin tier
    let team = viewerTeamMap.get(user);
    if (!team) {
      team = detectTeamFromGift(giftName, unitCoins, repeatCount);
      viewerTeamMap.set(user, team);
    }

    let vehicle = 'bus';
    if (totalCoins >= 100) vehicle = 'boss';
    else if (totalCoins >= 30) vehicle = 'mega';

    broadcast({
      type: 'spawn',
      team,
      vehicle,
      user,
      avatar,
      coins: totalCoins
    });
  });

  tiktokLive.on('like', (data) => {
    const user = data?.uniqueId || 'Viewer';
    const avatar = getAvatarUrl(data);
    const incomingLikes = Number(data?.likeCount || 1);
    const team = viewerTeamMap.get(user);
    if (!team) return;

    const prev = likeCounterMap.get(user) || 0;
    const next = prev + incomingLikes;
    const triggers = Math.floor(next / 50);
    likeCounterMap.set(user, next % 50);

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
  }, 12000);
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

server.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
  startTikTokConnector();
});