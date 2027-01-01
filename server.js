'use strict';

/**
 * Progressive Farkle multiplayer server.
 *
 * - REST: register / login / profile / leaderboard
 * - Socket.IO: authenticated real-time rooms (2-6 players)
 * - The game engine is authoritative: dice are rolled server-side and every
 *   keep/bank is validated. Clients only send intents.
 *
 * Run:  npm install && npm start   (PORT env, default 3000)
 * Accounts/stats live in Neon Postgres (DATABASE_URL env, Crystal
 * 2026-12-31) so free-Render restarts no longer wipe players. If
 * storage is down, guest play and rooms still run; account actions
 * fail with a plain message instead of crashing the game.
 */

const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const crypto = require('crypto');
const db = require('./db');
const engine = require('./engine');

const PORT = process.env.PORT || 3000;
const app = express();
app.use(express.json());

// ---------------------------------------------------------------------------
// Guest sessions (Crystal, 2026-12-18): strangers arriving from promotion
// can play with one tap, no sign-up wall. Guests are temporary in-memory
// identities only — no account row, no password, nothing persisted. Levels,
// history and call points do not survive the session; that is the reason
// to sign up. Guest ids are negative so they can never collide with a
// registered account id (or the computer's 'cpu').
// ---------------------------------------------------------------------------
const guestSessions = new Map(); // token -> guest profile
const guestsById = new Map();    // guest id -> guest profile
const guestCreationsByIp = new Map(); // ip -> [timestamps] (abuse guard)
let nextGuestId = -1;
const GUEST_SESSION_MS = 24 * 60 * 60 * 1000;

function guestProfile(g) {
  return {
    id: g.id,
    username: g.username,
    guest: true,
    gamesPlayed: 0,
    wins: 0,
    totalPoints: 0,
    callPoints: g.callPoints || 0,
    level: 1,
    diceSkin: g.diceSkin || 'Classic Ivory',
    chosenSkin: g.chosenSkin || null,
    gamesToNextLevel: 5,
    nextSkin: 'Street Crimson',
  };
}

function pruneGuests() {
  const cutoff = Date.now() - GUEST_SESSION_MS;
  for (const [token, g] of guestSessions) {
    if (g.createdAt < cutoff) {
      guestSessions.delete(token);
      guestsById.delete(g.id);
    }
  }
}

function getGuestByToken(token) {
  if (!token) return null;
  const g = guestSessions.get(token);
  if (!g) return null;
  if (g.createdAt < Date.now() - GUEST_SESSION_MS) {
    guestSessions.delete(token);
    guestsById.delete(g.id);
    return null;
  }
  return guestProfile(g);
}

function isGuestId(id) {
  return typeof id === 'number' && id < 0;
}

// A guest may never take a registered player's name (no impersonation).
// If account storage is down, guest play must not be blocked by it:
// the check fails open and the guest gets in (rooms are in memory).
async function registeredNameTaken(name) {
  try {
    return await db.usernameTaken(name);
  } catch (e) {
    console.error('guest name check (storage down, letting guest in):', e.message);
    return false;
  }
}

function guestNameTaken(name) {
  const wanted = name.toLowerCase();
  for (const g of guestsById.values()) {
    if (g.username.toLowerCase() === wanted) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// REST API
// ---------------------------------------------------------------------------

async function authFromHeader(req) {
  const h = req.headers.authorization || '';
  const m = h.match(/^Bearer (.+)$/);
  if (!m) return null;
  try {
    const user = await db.getUserByToken(m[1]);
    if (user) return user;
  } catch (e) {
    console.error('auth lookup (storage down):', e.message);
  }
  return getGuestByToken(m[1]);
}

app.post('/api/register', async (req, res) => {
  try {
    const profile = await db.createUser(req.body.username, req.body.password);
    const token = await db.createSession(profile.id);
    res.json({ token, user: profile });
  } catch (e) {
    res.status(e.code === 'DB_UNAVAILABLE' ? 503 : 400).json({ error: e.message });
  }
});

app.post('/api/login', async (req, res) => {
  try {
    const row = await db.verifyUser(req.body.username, req.body.password);
    const token = await db.createSession(row.id);
    res.json({ token, user: await db.getUserRowById(row.id) });
  } catch (e) {
    res.status(e.code === 'DB_UNAVAILABLE' ? 503 : 401).json({ error: e.message });
  }
});


// Play as Guest: one tap in, temporary name, no account. The name follows
// the same rules as a username, may not match a registered player's name,
// and is made unique among current guests by appending digits if needed
// (the returned profile carries the final name).
app.post('/api/guest', async (req, res) => {
  try {
    pruneGuests();
    const ip = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
    const now = Date.now();
    const recent = (guestCreationsByIp.get(ip) || []).filter(t => now - t < 60 * 60 * 1000);
    if (recent.length >= 20) throw new Error('too many guest sessions — try again in a bit');
    let name = String((req.body && req.body.username) || '').trim();
    if (!name) name = 'Guest' + Math.floor(1000 + Math.random() * 9000);
    if (name.length < 3 || name.length > 20) throw new Error('name must be 3-20 characters');
    if (!/^[a-zA-Z0-9_]+$/.test(name)) throw new Error('name: letters, numbers, underscore only');
    if (['computer', 'cpu'].includes(name.toLowerCase())) throw new Error('that name is taken — pick another');
    if (await registeredNameTaken(name)) {
      throw new Error('that name belongs to a registered player — pick another');
    }
    let finalName = name;
    while (guestNameTaken(finalName)) {
      const suffix = String(Math.floor(10 + Math.random() * 90));
      finalName = name.slice(0, 20 - suffix.length) + suffix;
    }
    const guest = {
      id: nextGuestId--,
      username: finalName,
      callPoints: 0,
      diceSkin: 'Classic Ivory',
      chosenSkin: null,
      createdAt: now,
    };
    const token = crypto.randomBytes(32).toString('hex');
    guestSessions.set(token, guest);
    guestsById.set(guest.id, guest);
    recent.push(now);
    guestCreationsByIp.set(ip, recent);
    res.json({ token, user: guestProfile(guest) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/me', async (req, res) => {
  const user = await authFromHeader(req);
  if (!user) return res.status(401).json({ error: 'not logged in' });
  res.json({ user });
});

// Pick a die on the dice page (unlocked by level or by call points).
app.post('/api/skin', async (req, res) => {
  const user = await authFromHeader(req);
  if (!user) return res.status(401).json({ error: 'not logged in' });
  try {
    if (user.guest) {
      // Guest dice picks live for the session only, unlocked by the
      // call points earned this session (guests are always Level 1).
      const skin = db.SKINS.find(x => x.name === String(req.body.skin || '').trim());
      if (!skin) throw new Error('unknown dice');
      const g = guestsById.get(user.id);
      if (!g) return res.status(401).json({ error: 'not logged in' });
      if (!db.skinUnlocked(skin, { call_points: g.callPoints || 0 }, 1)) {
        throw new Error(`${skin.name} dice unlock at Level ${skin.unlockLevel} or ${skin.callPoints.toLocaleString()} call points`);
      }
      g.chosenSkin = skin.name;
      g.diceSkin = skin.name;
      return res.json({ user: guestProfile(g) });
    }
    const profile = await db.setChosenSkin(user.id, req.body.skin);
    // Refresh the cached profile on any seat this player holds, so the
    // new die shows next state without querying storage per roll.
    for (const room of rooms.values()) {
      const rp = room.players.find(p => p.userId === user.id);
      if (rp) cacheProfileOnSeat(rp, profile);
    }
    res.json({ user: profile });
  } catch (e) {
    res.status(e.code === 'DB_UNAVAILABLE' ? 503 : 400).json({ error: e.message });
  }
});

app.get('/api/leaderboard', async (req, res) => {
  try {
    res.json({ leaderboard: await db.leaderboard() });
  } catch (e) {
    console.error('leaderboard (storage down):', e.message);
    res.json({ leaderboard: [] });
  }
});

app.get('/api/history', async (req, res) => {
  try {
    res.json({ games: await db.getRecentGames() });
  } catch (e) {
    console.error('history (storage down):', e.message);
    res.json({ games: [] });
  }
});

// Serve the client.
app.use(express.static(__dirname));

// ---------------------------------------------------------------------------
// Socket.IO rooms
// ---------------------------------------------------------------------------

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

io.use(async (socket, next) => {
  try {
    const token = socket.handshake.auth && socket.handshake.auth.token;
    let user = null;
    try {
      user = await db.getUserByToken(token);
    } catch (e) {
      console.error('socket auth lookup (storage down):', e.message);
    }
    user = user || getGuestByToken(token);
    if (!user) return next(new Error('not authenticated'));
    socket.user = user;
    next();
  } catch (e) {
    next(new Error('not authenticated'));
  }
});

const rooms = new Map(); // code -> room
const lobbyNames = new Map(); // socketId -> username, for the who's-here list

function makeCode() {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = Array.from({ length: 4 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  } while (rooms.has(code));
  return code;
}

// Rejoin code: a second short code per room, separate from the room code.
// If a player gets logged out by accident, they type this in the lobby to
// get their own seat back — the room code alone can't do that mid-game.
function makeRejoinCode() {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = Array.from({ length: 4 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  } while ([...rooms.values()].some(r => r.code === code || r.rejoinCode === code));
  return code;
}

// Avatars: players pick one from this fixed set on the setup card; anything
// else is ignored so a client can't inject arbitrary text into player lists.
const AVATARS = ['😀','😎','🤠','🦁','🐶','🐱','🦊','🐼','🦄','👾','🤖','👽'];
function validAvatar(a) {
  if (AVATARS.includes(a)) return a;
  // A player's own picture, shrunk on their phone to a small data URL.
  if (typeof a === 'string' && a.length <= 160000 &&
      /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(a)) return a;
  return null;
}

function roomInfo(room) {
  return {
    code: room.code,
    rejoinCode: room.rejoinCode || null,
    hostId: room.hostId,
    started: !!room.game,
    solo: !!room.solo,
    rematch: room.rematch ? { fromId: room.rematch.fromId, fromName: room.rematch.fromName, yes: [...room.rematch.yes] } : null,
    players: room.players.map(p => ({ userId: p.userId, username: p.username, avatar: p.avatar || null, guest: !!p.guest })),
  };
}

// Profile cache (Neon move, 2026-12-31): a registered player's die,
// wins and last-roll wins are cached on their room seat when they sit
// down, and refreshed at game end / dice-page pick. State emits (every
// roll, keep and bank) read the cache only — dice never wait on the
// network or on Neon waking up.
function cacheProfileOnSeat(seat, profile) {
  if (!seat || !profile) return;
  seat.skin = profile.diceSkin || 'Classic Ivory';
  seat.wins = profile.wins || 0;
  seat.callPoints = profile.callPoints || 0;
  if (profile.username) seat.profileUsername = profile.username;
}

// Fill in last-roll wins (and re-check the profile) in the background;
// when it lands, send a fresh state so the face-off numbers are right.
function refreshSeatProfile(room, seat) {
  if (!seat || isGuestId(seat.userId) || seat.userId === BOT_ID) return;
  (async () => {
    try {
      const profile = await db.getUserRowById(seat.userId);
      if (profile) {
        cacheProfileOnSeat(seat, profile);
        seat.lastRollWins = await db.countFinalRoundWins(profile.username);
      }
      if (rooms.get(room.code) === room && room.game) emitState(room);
    } catch (e) {
      console.error('seat profile refresh (storage down, cache kept):', e.message);
    }
  })();
}

// Each player's effective die, so clients can show others' dice and pick
// a table color that differs from every die in the room. The computer
// always rolls Classic Ivory. Read from the seat cache (see above); a
// dice-page pick refreshes the cache, so it shows next state.
function gameStateWithSkins(room) {
  if (!room.game) return null;
  const state = engine.publicState(room.game);
  state.players = state.players.map(p => {
    // Face-off stats: real wins from the account, and last-roll wins
    // counted from final-round wins in game history. The computer has
    // none (solo games never touch the database).
    if (p.id === BOT_ID) return { ...p, skin: 'Classic Ivory', wins: 0, lastRollWins: 0 };
    if (isGuestId(p.id)) {
      const g = guestsById.get(p.id);
      return { ...p, skin: g ? (g.diceSkin || 'Classic Ivory') : 'Classic Ivory', wins: 0, lastRollWins: 0, guest: true };
    }
    const seat = room.players.find(rp => rp.userId === p.id);
    return {
      ...p,
      skin: (seat && seat.skin) || 'Classic Ivory',
      wins: (seat && seat.wins) || 0,
      lastRollWins: (seat && seat.lastRollWins) || 0,
    };
  });
  return state;
}

function emitState(room, lastEvent = null) {
  io.to(room.code).emit('state', {
    room: roomInfo(room),
    game: gameStateWithSkins(room),
    lastEvent,
  });
  scheduleBot(room);
}

function describeEvent(type, game, actorName, detail) {
  return { type, actorName, detail, at: Date.now() };
}

// ---------------------------------------------------------------------------
// Call the Roll (Crystal's idea, 2026-12-11)
// ---------------------------------------------------------------------------
// While someone else is rolling, each waiting human can call the NEXT roll:
// "Safe" (it scores, +25) or "Bust!" (no scoring dice, +100). Calls live on
// the room, lock the moment the roller rolls, and resolve against the
// engine's own bust result — scoring code is never touched, and the points
// go on the account toward dice sets, never into the game score. The
// roller is never slowed or blocked waiting for calls. The computer does
// not call; in solo games the human calls the computer's rolls.
function clearCalls(room) {
  if (room) room.calls = {};
}

async function resolveCalls(room, rollerId, rollerName, busted) {
  const calls = room.calls || {};
  room.calls = {};
  for (const [userId, call] of Object.entries(calls)) {
    const id = Number(userId);
    if (id === rollerId) continue; // cannot call your own roll
    const correct = busted ? call === 'bust' : call === 'safe';
    const points = correct ? (call === 'bust' ? 100 : 25) : 0;
    let total = 0;
    if (isGuestId(id)) {
      // Guest call points accumulate for the session only.
      const g = guestsById.get(id);
      if (g) { g.callPoints = (g.callPoints || 0) + points; total = g.callPoints; }
    } else {
      try { total = await db.addCallPoints(id, points); } catch (e) { console.error('call points:', e.message); }
    }
    const rp = room.players.find(p => p.userId === id);
    if (rp && rp.socketId) {
      io.to(rp.socketId).emit('callResult', {
        call, busted: !!busted, correct, points, callPoints: total,
        rollerName, at: Date.now(),
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Computer opponent (solo games)
// ---------------------------------------------------------------------------
// The computer is just another player id ('cpu') rolling the SAME server-side
// dice through the SAME engine calls as a human — same chances, no rigging.
// It plays a sensible casual game: keep every scoring die, bank whenever the
// rules allow (and, in the final round, only when banking overtakes the
// leader — otherwise it keeps rolling, since banking short of the lead
// cannot win). It can bust and lose like anyone else.
// Solo games are practice: they never touch the database (no levels, no
// history), so a solo win can't farm progress.
const BOT_ID = 'cpu';
const BOT_NAME = 'Computer';

// Which dice the computer keeps from the current roll: every die of a face
// that scores in the current context (1s, 5s, activated faces, or faces that
// reach 3 of a kind with dice already kept this roll set). Straight / three
// pairs on a fresh six are kept all at once for the combo. Four of a kind +
// a pair is not doubles (Crystal's rule, 2026-12-21): the generic loop
// keeps the set plus any singly scoring pair dice. This
// mirrors the engine's own keep validation, so the selection is always legal.
function botKeepIndices(game) {
  const t = game.turn;
  const dice = t.rolled;
  if (t.freshSix && dice.length === 6 && (engine.isStraight(dice) || engine.isThreePairs(dice))) {
    return dice.map((_, i) => i);
  }
  const counts = engine.countValues(dice);
  const keep = [];
  for (const key of Object.keys(counts)) {
    const f = Number(key);
    const scores = f === 1 || f === 5 || !!t.activated[f] || (t.counts[f] || 0) + counts[key] >= 3;
    if (scores) dice.forEach((v, i) => { if (v === f) keep.push(i); });
  }
  return keep.sort((a, b) => a - b);
}

function botShouldBank(game) {
  if (!game.finalRound) return true;
  const leader = game.players[game.finalRound.leader];
  const bot = game.players[game.current];
  return bot.score + game.turn.turnTotal >= leader.score + 50;
}

// If the computer won the toss, it calls the game itself — Crystal's
// standing computer call: 1,000 on, 1,000 to bank, 2 dice left.
// Returns the call when it made one, so the event can show it.
function maybeComputerCall(room) {
  const game = room.game;
  if (!game || game.phase !== 'call') return null;
  if (game.players[game.current].id !== BOT_ID) return null;
  // Give the human a few seconds to read the call before the first roll.
  room.botDelayOnce = 5500;
  return engine.setCall(game, game.current, engine.constants.COMPUTER_CALL);
}

// If the toss winner leaves before calling, the call passes to the next
// seated player so the game never stalls waiting on an empty chair.
function passCallIfCallerLeft(room, leftUserId) {
  const g = room.game;
  if (!g || g.phase !== 'call') return;
  if (g.players[g.current].id !== leftUserId) return;
  const seated = new Set(room.players.map(p => p.userId));
  for (let k = 1; k <= g.players.length; k++) {
    const idx = (g.current + k) % g.players.length;
    if (seated.has(g.players[idx].id)) { g.current = idx; return; }
  }
}

// Schedule the computer's next move after a state change, if it is the
// computer's turn (or throw) and no move is already pending. One timer per
// room, so moves never double-fire.
function scheduleBot(room) {
  if (!room || !room.solo || !room.game || room.botTimer) return;
  const game = room.game;
  const botIdx = game.players.findIndex(p => p.id === BOT_ID);
  if (botIdx < 0) return;
  if (game.phase === 'rolloff') {
    if (!game.rolloff || !game.rolloff.contenders.includes(botIdx)) return;
    if (game.rolloff.rolls[botIdx] !== undefined) return;
    room.botTimer = setTimeout(() => { room.botTimer = null; doBotMove(room); }, 1000);
  } else if (game.phase === 'play') {
    if (!game.turn || game.players[game.current].id !== BOT_ID) return;
    // 1500ms before the computer rolls/banks so the human has a fair
    // moment to call the roll; the keep pause stays snappy.
    let delay = game.turn.awaiting === 'keep' ? 700 : 1500;
    if (room.botDelayOnce) { delay = room.botDelayOnce; room.botDelayOnce = null; }
    room.botTimer = setTimeout(() => { room.botTimer = null; doBotMove(room); }, delay);
  }
}

function doBotMove(room) {
  if (rooms.get(room.code) !== room) return; // room deleted (player left)
  const game = room.game;
  if (!game) return;
  const botIdx = game.players.findIndex(p => p.id === BOT_ID);
  if (botIdx < 0) return;
  try {
    if (game.phase === 'rolloff') {
      if (!game.rolloff || !game.rolloff.contenders.includes(botIdx)) return;
      if (game.rolloff.rolls[botIdx] !== undefined) return;
      const value = engine.rollOffThrow(game, botIdx);
      // Same snapshot as the human throw (see rolloffThrow): the reveal
      // needs this round's throws before resolve clears them.
      const rollsSnapshot = game.rolloff ? { ...game.rolloff.rolls } : {};
      const roundSnapshot = game.rolloff ? game.rolloff.round : 1;
      const res = engine.resolveRollOff(game);
      if (res.done) {
        const call = maybeComputerCall(room);
        const firstName = room.players.find(p => p.userId === game.players[game.current].id).username;
        emitState(room, describeEvent('gameStarted', game, firstName, { first: firstName, rolls: rollsSnapshot, round: roundSnapshot, winnerIdx: game.current, call }));
      } else if (res.tied) {
        emitState(room, describeEvent('rolloffTie', game, BOT_NAME, { tied: res.tied }));
      } else {
        emitState(room, describeEvent('rolloffThrow', game, BOT_NAME, { player: botIdx, value }));
      }
      return;
    }
    if (game.phase !== 'play' || !game.turn) return;
    if (game.players[game.current].id !== BOT_ID) return;
    const t = game.turn;
    if (t.awaiting === 'keep') {
      const indices = botKeepIndices(game);
      if (indices.length === 0) return; // cannot happen: a keepable roll always has a scoring die
      const res = engine.keep(game, indices);
      if (res.hotDice) emitState(room, describeEvent('hotDice', game, BOT_NAME, { kept: res.kept, delta: res.delta, combo: res.combo }));
      else if (res.doubles) emitState(room, describeEvent('doubles', game, BOT_NAME, { kept: res.kept, delta: res.delta }));
      else emitState(room, describeEvent('kept', game, BOT_NAME, { kept: res.kept, delta: res.delta, combo: res.combo }));
      return;
    }
    if (t.awaiting === 'roll' || t.awaiting === 'decision') {
      if (t.awaiting === 'decision' && engine.canBank(game) && botShouldBank(game)) {
        clearCalls(room); // banked instead of rolling: calls for that roll lapse
        const res = engine.bank(game);
        emitState(room, describeEvent(game.phase === 'over' ? 'gameOver' : 'banked', game, BOT_NAME, { banked: res.banked, score: res.score }));
        return;
      }
      const res = engine.roll(game);
      resolveCalls(room, BOT_ID, BOT_NAME, !!res.bust).catch(e => console.error('call points:', e.message));
      if (res.instantWin) emitState(room, describeEvent('instantWin', game, BOT_NAME, { dice: res.dice }));
      else if (res.bust) emitState(room, describeEvent('bust', game, BOT_NAME, { dice: res.dice }));
      else if (res.doubles) emitState(room, describeEvent('doubles', game, BOT_NAME, { dice: res.dice }));
      else emitState(room, describeEvent('rolled', game, BOT_NAME, { dice: res.dice }));
      return;
    }
  } catch (e) { console.error('bot move:', e.message); }
}

io.on('connection', (socket) => {
  let currentCode = null;
  const me = () => ({
    userId: socket.user.id,
    username: socket.user.username,
    guest: !!socket.user.guest,
    skin: socket.user.diceSkin || 'Classic Ivory',
    wins: socket.user.wins || 0,
    lastRollWins: 0,
    callPoints: socket.user.callPoints || 0,
  });

  function getRoom() {
    let room = currentCode && rooms.get(currentCode);
    if (!room) {
      // Silent self-heal (Crystal, 2027-01-01): if this player still
      // holds a seat in a room, they are in that room — restore the
      // pointer instead of telling a seated player they are not.
      for (const r of rooms.values()) {
        const seat = r.players.find(p => p.userId === socket.user.id);
        if (seat) {
          seat.socketId = socket.id;
          currentCode = r.code;
          socket.join(r.code);
          room = r;
          break;
        }
      }
    }
    if (!room) throw new Error('not in a room');
    // A seated player taking an action is present, not abandoned:
    // never let a stale abandon timer delete their room under them.
    const seat = room.players.find(p => p.userId === socket.user.id);
    if (seat && seat.socketId === socket.id && room.abandonTimer) {
      clearTimeout(room.abandonTimer);
      room.abandonTimer = null;
    }
    return room;
  }

  // True when this socket is a stale copy: the player already came
  // back on a newer socket, so this socket's leave/disconnect must
  // not touch the room (Crystal, 2027-01-01: an old socket noticed
  // dead minutes after she rejoined armed the solo abandon timer,
  // which deleted her room mid-roll in the next game).
  function isStaleSocket(room) {
    const seat = room.players.find(p => p.userId === socket.user.id);
    return !!(seat && seat.socketId && seat.socketId !== socket.id);
  }

  function requireSeat(room) {
    if (!room.players.some(p => p.userId === socket.user.id)) {
      throw new Error('not seated in this room');
    }
  }

  // Who's in the lobby right now (names only, Crystal 2026-12-22)
  function broadcastLobby() { io.emit('lobbyPeople', [...new Set(lobbyNames.values())]); }
  socket.on('lobbyEnter', () => { lobbyNames.set(socket.id, socket.user.username); broadcastLobby(); });

  // Invite someone in the lobby to your room (Crystal, 2026-12-22)
  socket.on('invitePlayer', ({ toName, code } = {}, ack) => {
    try {
      const room = rooms.get(code);
      if (!room || !room.players.some(p => p.userId === socket.user.id)) throw new Error('room not found');
      let sent = false;
      for (const [sid, name] of lobbyNames) {
        if (name === toName && sid !== socket.id) {
          io.to(sid).emit('gameInvite', { from: socket.user.username, code });
          sent = true;
        }
      }
      if (!sent) throw new Error(toName + ' is not in the lobby right now');
      ack({ ok: true });
    } catch (e) { ack({ ok: false, error: e.message }); }
  });

  socket.on('createRoom', ({ avatar } = {}, ack) => {
    try {
      if (currentCode) throw new Error('already in a room');
      const code = makeCode();
      const room = {
        code,
        rejoinCode: makeRejoinCode(),
        hostId: socket.user.id,
        players: [{ ...me(), socketId: socket.id, avatar: validAvatar(avatar) }],
        game: null,
        calls: {},
      };
      rooms.set(code, room);
      currentCode = code;
      socket.join(code);
      ack({ ok: true, code });
      refreshSeatProfile(room, room.players[0]);
      emitState(room, describeEvent('roomCreated', null, socket.user.username, { code }));
    } catch (e) { ack({ ok: false, error: e.message }); }
  });

  socket.on('joinRoom', ({ code, avatar } = {}, ack) => {
    try {
      if (currentCode) throw new Error('already in a room');
      const room = rooms.get(String(code || '').toUpperCase());
      if (!room) throw new Error('room not found');
      if (room.solo) throw new Error('this is a solo game');
      if (room.game) throw new Error('game already started');
      if (room.players.length >= 6) throw new Error('room is full');
      if (room.players.some(p => p.userId === socket.user.id)) throw new Error('already in room');
      room.players.push({ ...me(), socketId: socket.id, avatar: validAvatar(avatar) });
      currentCode = room.code;
      socket.join(room.code);
      ack({ ok: true, code: room.code });
      refreshSeatProfile(room, room.players[room.players.length - 1]);
      emitState(room, describeEvent('playerJoined', null, socket.user.username, {}));
    } catch (e) { ack({ ok: false, error: e.message }); }
  });

  // Solo game against the computer: no room code to share, no waiting.
  // The game starts in the roll-off at once; the computer plays through the
  // bot driver (scheduleBot/doBotMove above).
  socket.on('solo', ({ avatar } = {}, ack) => {
    try {
      if (currentCode) throw new Error('already in a room');
      const code = makeCode();
      const room = {
        code,
        rejoinCode: makeRejoinCode(),
        hostId: socket.user.id,
        solo: true,
        players: [
          { ...me(), socketId: socket.id, avatar: validAvatar(avatar) },
          { userId: BOT_ID, username: BOT_NAME, socketId: null, avatar: '🤖', bot: true },
        ],
        game: engine.createGame([socket.user.id, BOT_ID]),
        calls: {},
        botTimer: null,
        abandonTimer: null,
      };
      rooms.set(code, room);
      currentCode = code;
      socket.join(code);
      ack({ ok: true, code });
      refreshSeatProfile(room, room.players[0]);
      emitState(room, describeEvent('rolloffStarted', room.game, socket.user.username, { solo: true }));
    } catch (e) { ack({ ok: false, error: e.message }); }
  });
  // the server forgot this socket's room, so a player already in the game
  // must be able to come back and catch up instead of tapping on a stale screen.
  // Rejoin after a dropped connection (e.g. the tab went to the background):
  // the server forgot this socket's room, so a player already in the game
  // must be able to come back and catch up instead of tapping on a stale screen.
  socket.on('rejoin', ({ code, avatar } = {}, ack) => {
    try {
      const r = rooms.get(String(code || '').toUpperCase());
      if (!r) throw new Error('room not found');
      if (r.abandonTimer) { clearTimeout(r.abandonTimer); r.abandonTimer = null; }
      const inGame = r.game && r.game.players.some(p => p.id === socket.user.id);
      let player = r.players.find(p => p.userId === socket.user.id);
      if (!player && !inGame) throw new Error('not in this room');
      if (!player) {
        player = { ...me(), socketId: socket.id, avatar: validAvatar(avatar) };
        r.players.push(player);
        refreshSeatProfile(r, player);
      } else player.socketId = socket.id;
      currentCode = r.code;
      socket.join(r.code);
      ack({ ok: true });
      emitState(r, describeEvent('playerRejoined', r.game, socket.user.username, {}));
    } catch (e) { ack({ ok: false, error: e.message }); }
  });

  // Seats a logged-out player can reclaim with the rejoin code: game
  // players who are not currently connected. A seat counts as occupied
  // only while its player's socket is live — so a code can never take
  // the seat of someone still playing. Names come from the accounts
  // database, since a dropped player is no longer in room.players.
  async function reclaimableSeats(room) {
    if (!room.game) return [];
    const live = new Set(room.players
      .filter(p => p.socketId && io.sockets.sockets.get(p.socketId))
      .map(p => p.userId));
    const seats = [];
    for (const p of room.game.players) {
      if (p.id === BOT_ID || live.has(p.id)) continue;
      let username = 'Player';
      const inRoom = room.players.find(rp => rp.userId === p.id);
      if (inRoom) username = inRoom.username;
      else if (isGuestId(p.id) && guestsById.get(p.id)) username = guestsById.get(p.id).username;
      else {
        try {
          const row = await db.getUserRowById(p.id);
          if (row) username = row.username;
        } catch (e) { /* name stays 'Player' */ }
      }
      seats.push({ id: p.id, username });
    }
    return seats;
  }

  function findRoomByRejoinCode(code) {
    const c = String(code || '').toUpperCase();
    for (const r of rooms.values()) if (r.rejoinCode === c) return r;
    return null;
  }

  // Look up a rejoin code: which empty seats can be reclaimed in that
  // room. The lobby shows them as buttons — tap your own name.
  socket.on('lookupRejoin', async ({ code } = {}, ack) => {
    try {
      const r = findRoomByRejoinCode(code);
      if (!r) throw new Error('rejoin code not found');
      ack({ ok: true, seats: (await reclaimableSeats(r)).map(s => s.username) });
    } catch (e) { ack({ ok: false, error: e.message }); }
  });

  // Reclaim your own seat with the rejoin code. The seat keeps its
  // original name, so the table looks the same to everyone else; only
  // the account behind it changes. The game engine keys players by id,
  // so the engine seat is rebound too, and the host crown moves with
  // the seat if the host is the one coming back.
  socket.on('reclaimSeat', async ({ code, username, avatar } = {}, ack) => {
    try {
      if (currentCode) throw new Error('already in a room');
      const r = findRoomByRejoinCode(code);
      if (!r) throw new Error('rejoin code not found');
      if (!r.game) throw new Error('no game in progress — join with the room code');
      if (r.abandonTimer) { clearTimeout(r.abandonTimer); r.abandonTimer = null; }
      const seat = (await reclaimableSeats(r)).find(s => s.username === username);
      if (!seat) throw new Error('that seat is taken or not in this game');
      if (r.players.some(p => p.userId === socket.user.id)) throw new Error('already in room');
      const existing = r.players.find(p => p.userId === seat.id);
      if (existing) {
        existing.userId = socket.user.id;
        existing.guest = !!socket.user.guest;
        existing.socketId = socket.id;
        existing.avatar = validAvatar(avatar);
        cacheProfileOnSeat(existing, socket.user);
        existing.lastRollWins = 0;
        refreshSeatProfile(r, existing);
      } else {
        const seatPlayer = { ...me(), username: seat.username, socketId: socket.id, avatar: validAvatar(avatar) };
        r.players.push(seatPlayer);
        refreshSeatProfile(r, seatPlayer);
      }
      const gp = r.game.players.find(p => p.id === seat.id);
      if (gp) gp.id = socket.user.id;
      if (r.hostId === seat.id || r.formerHostId === seat.id) { r.hostId = socket.user.id; r.formerHostId = null; }
      currentCode = r.code;
      socket.join(r.code);
      ack({ ok: true });
      emitState(r, describeEvent('playerRejoined', r.game, seat.username, {}));
    } catch (e) { ack({ ok: false, error: e.message }); }
  });

  socket.on('setAvatar', ({ avatar } = {}) => {
    try {
      const room = getRoom();
      const p = room.players.find(p => p.userId === socket.user.id);
      if (!p) return;
      p.avatar = validAvatar(avatar);
      emitState(room);
    } catch (e) { /* not in a room: local choice already applied */ }
  });

  // Taunts: preset phrases, emoji reactions, and short custom comments.
  // Broadcast as their own event (not game state) so they never disturb the
  // game; everyone in the room sees a speech bubble. One taunt per player
  // per 2 seconds so nobody can flood the table.
  const TAUNT_PHRASES = [
    "you're burnt", 'run it back', 'haha', 'my turn', 'dice are loaded',
    "it's gettin' heavy", 'And No More', 'And Rolling', 'All money',
    'get yo kids out the street', "gud lookin' out", 'awe', 'Sweet', 'YES',
    "oops, didn't mean to take your dice",
  ];
  const TAUNT_EMOJIS = ['😊', '😠', '😢', '😨', '🤬', '😬'];
  let lastTauntAt = 0;
  socket.on('taunt', ({ kind, text } = {}) => {
    try {
      const room = getRoom();
      const now = Date.now();
      if (now - lastTauntAt < 2000) return;
      let clean = null;
      if (kind === 'phrase' && TAUNT_PHRASES.includes(text)) clean = text;
      else if (kind === 'emoji' && TAUNT_EMOJIS.includes(text)) clean = text;
      else if (kind === 'comment' && typeof text === 'string') {
        const t = text.trim();
        if (t.length >= 1 && t.length <= 120) clean = t;
      }
      if (clean === null) return;
      lastTauntAt = now;
      const p = room.players.find(p => p.userId === socket.user.id);
      io.to(room.code).emit('taunt', {
        userId: socket.user.id,
        username: socket.user.username,
        avatar: p ? p.avatar : null,
        kind, text: clean, at: now,
      });
    } catch (e) { /* not in a room: nothing to taunt in */ }
  });

  // WAKE UP! nudge: a waiting player buzzes the slow player's screen.
  // Only on that player's turn, never the computer, at most once per
  // sender per 20 seconds so nobody can spam it. The 5-second wait
  // lives in the button (it only appears after 5 seconds with no action
  // from the current player); the server enforces turn + throttle.
  // Broadcast to the room so every screen clears the mid-board name for
  // this turn; the target also gets the banner + walkie-talkie chirp.
  // Like taunts, it never touches game state.
  let lastNudgeAt = 0;
  socket.on('nudge', () => {
    try {
      const room = getRoom();
      const g = room.game;
      if (!g || g.phase !== 'play') return;
      const now = Date.now();
      if (now - lastNudgeAt < 20000) return;
      const target = g.players[g.current];
      if (!target || target.id === BOT_ID) return;
      if (target.id === socket.user.id) return;
      lastNudgeAt = now;
      io.to(room.code).emit('nudged', {
        targetId: target.id,
        fromName: socket.user.username,
        at: now,
      });
    } catch (e) { /* not in a room: nothing to nudge */ }
  });

  // Call the Roll: a waiting human calls the roller's next roll. One call
  // per player per roll; tapping again changes it until the roll locks it.
  socket.on('callRoll', ({ call } = {}, ack) => {
    try {
      const room = getRoom();
      requireSeat(room);
      const g = room.game;
      if (!g || g.phase !== 'play' || !g.turn) throw new Error('no roll to call right now');
      if (call !== 'safe' && call !== 'bust') throw new Error('call Safe or Bust');
      if (!g.players.some(p => p.id === socket.user.id)) throw new Error('not in this game');
      if (g.players[g.current].id === socket.user.id) throw new Error('you cannot call your own roll');
      if (!room.calls) room.calls = {};
      room.calls[socket.user.id] = call;
      if (ack) ack({ ok: true, call });
    } catch (e) { if (ack) ack({ ok: false, error: e.message }); }
  });

  socket.on('startGame', (_, ack) => {
    try {
      const room = getRoom();
      requireSeat(room);
      if (room.solo) throw new Error('solo game already running');
      if (room.hostId !== socket.user.id) throw new Error('only the host can start');
      if (room.players.length < 2) throw new Error('need at least 2 players');
      const game = engine.createGame(room.players.map(p => p.userId));
      room.game = game;
      clearCalls(room);
      for (const p of room.players) refreshSeatProfile(room, p);
      ack({ ok: true });
      emitState(room, describeEvent('rolloffStarted', game, socket.user.username, {}));
    } catch (e) { ack({ ok: false, error: e.message }); }
  });

  socket.on('rolloffThrow', (_, ack) => {
    try {
      const room = getRoom();
      requireSeat(room);
      const game = room.game;
      if (!game || game.phase !== 'rolloff') throw new Error('roll-off is not running');
      const playerIdx = game.players.findIndex(p => p.id === socket.user.id);
      if (playerIdx < 0) throw new Error('not in this game');
      const value = engine.rollOffThrow(game, playerIdx);
      // Snapshot this round's throws BEFORE resolving: resolve clears
      // game.rolloff, and both players need to see both dice held on
      // screen (the roll-off reveal) before play begins.
      const rollsSnapshot = game.rolloff ? { ...game.rolloff.rolls } : {};
      const roundSnapshot = game.rolloff ? game.rolloff.round : 1;
      const res = engine.resolveRollOff(game);
      ack({ ok: true, value });
      if (res.done) {
        const call = maybeComputerCall(room);
        const firstName = room.players.find(p => p.userId === game.players[game.current].id).username;
        emitState(room, describeEvent('gameStarted', game, firstName, { first: firstName, rolls: rollsSnapshot, round: roundSnapshot, winnerIdx: game.current, call }));
      } else if (res.tied) {
        emitState(room, describeEvent('rolloffTie', game, socket.user.username, { tied: res.tied }));
      } else {
        emitState(room, describeEvent('rolloffThrow', game, socket.user.username, { player: playerIdx, value }));
      }
    } catch (e) { ack({ ok: false, error: e.message }); }
  });

  // The toss winner calls the game (Crystal, 2026-12-25): get on the
  // board / to bank / dice left. Everyone sees the call before the
  // first roll. Run-it-back starts a fresh toss and a fresh call.
  socket.on('callGame', ({ onBoard, bankAt, diceLeft } = {}, ack) => {
    try {
      const room = getRoom();
      requireSeat(room);
      const game = room.game;
      if (!game || game.phase !== 'call') throw new Error('not time to call the game');
      const playerIdx = game.players.findIndex(p => p.id === socket.user.id);
      const call = engine.setCall(game, playerIdx, { onBoard, bankAt, diceLeft });
      ack({ ok: true, call });
      emitState(room, describeEvent('gameCalled', game, socket.user.username, { call, caller: playerIdx }));
    } catch (e) { ack({ ok: false, error: e.message }); }
  });

  function guardTurn(room) {
    requireSeat(room);
    if (!room.game || room.game.phase !== 'play') throw new Error('no game in progress');
    const game = room.game;
    const currentUserId = game.players[game.current].id;
    if (currentUserId !== socket.user.id) throw new Error('not your turn');
    return game;
  }

  async function afterAction(room, game, event) {
    // Solo games are practice: never persist scores or history.
    if (room.solo) { emitState(room, event); return; }
    // Persist scores + history when the game ends.
    if (game.phase === 'over') {
      // Guests leave no trace in the database: no level/history updates
      // for them. Registered opponents still record normally. A guest
      // winner is named with a (guest) tag so the win can never attach
      // to a future account that registers the same name.
      const points = {};
      const entries = [];
      for (const p of game.players) {
        if (isGuestId(p.id)) continue;
        points[p.id] = p.score;
        const rp = room.players.find(r => r.userId === p.id);
        entries.push({ userId: p.id, username: rp ? rp.username : 'Player', score: p.score });
      }
      const winnerId = game.players[game.winner].id;
      const winnerEntry = entries.find(e => e.userId === winnerId);
      const winnerRoomPlayer = room.players.find(r => r.userId === winnerId);
      const winnerName = winnerEntry
        ? winnerEntry.username
        : ((winnerRoomPlayer ? winnerRoomPlayer.username : 'Guest') + ' (guest)');
      try {
        if (Object.keys(points).length) await db.recordGameResult(points, winnerId);
        if (entries.length) await db.recordGameHistory(entries, winnerName, game.winReason);
      } catch (e) { console.error('record game:', e.message); }
      // Refresh cached profiles (levels/wins may have changed).
      for (const p of room.players) {
        if (isGuestId(p.userId) || p.userId === BOT_ID) continue;
        try {
          const fresh = await db.getUserRowById(p.userId);
          if (fresh) {
            p.username = fresh.username;
            cacheProfileOnSeat(p, fresh);
            p.lastRollWins = await db.countFinalRoundWins(fresh.username);
          }
        } catch (e) { console.error('profile refresh after game:', e.message); }
      }
    }
    emitState(room, event);
  }

  socket.on('roll', (_, ack) => {
    try {
      const room = getRoom();
      const game = guardTurn(room);
      const res = engine.roll(game);
      resolveCalls(room, socket.user.id, socket.user.username, !!res.bust).catch(e => console.error('call points:', e.message));
      ack({ ok: true, rolled: res.dice });
      const name = socket.user.username;
      if (res.instantWin) {
        afterAction(room, game, describeEvent('instantWin', game, name, { dice: res.dice })).catch(e => console.error('afterAction:', e.message));
      } else if (res.bust) {
        afterAction(room, game, describeEvent('bust', game, name, { dice: res.dice })).catch(e => console.error('afterAction:', e.message));
      } else if (res.doubles) {
        emitState(room, describeEvent('doubles', game, name, { dice: res.dice }));
      } else {
        emitState(room, describeEvent('rolled', game, name, { dice: res.dice }));
      }
    } catch (e) { ack({ ok: false, error: e.message }); }
  });

  socket.on('keep', ({ indices } = {}, ack) => {
    try {
      const room = getRoom();
      const game = guardTurn(room);
      const res = engine.keep(game, indices);
      ack({ ok: true, kept: res.kept, delta: res.delta });
      const name = socket.user.username;
      if (res.hotDice) {
        emitState(room, describeEvent('hotDice', game, name, { kept: res.kept, delta: res.delta, combo: res.combo }));
      } else if (res.doubles) {
        emitState(room, describeEvent('doubles', game, name, { kept: res.kept, delta: res.delta }));
      } else {
        emitState(room, describeEvent('kept', game, name, { kept: res.kept, delta: res.delta, combo: res.combo }));
      }
    } catch (e) { ack({ ok: false, error: e.message }); }
  });

  socket.on('bank', (_, ack) => {
    try {
      const room = getRoom();
      const game = guardTurn(room);
      clearCalls(room); // banked instead of rolling: calls for that roll lapse
      const res = engine.bank(game);
      ack({ ok: true, banked: res.banked });
      afterAction(room, game, describeEvent(
        game.phase === 'over' ? 'gameOver' : 'banked',
        game, socket.user.username, { banked: res.banked, score: res.score }
      )).catch(e => console.error('afterAction:', e.message));
    } catch (e) { ack({ ok: false, error: e.message }); }
  });

  // Run it back needs a yes from everybody (Crystal, 2026-12-22):
  // anybody can propose, the other players get to say yes or no, and
  // the new game only starts when every human player has said yes.
  // The computer always says yes, so solo run-it-back starts at once.
  function startRematch(room, actorName) {
    room.rematch = null;
    if (room.abandonTimer) { clearTimeout(room.abandonTimer); room.abandonTimer = null; }
    const game = engine.createGame(room.players.map(p => p.userId));
    room.game = game;
    clearCalls(room);
    emitState(room, describeEvent('rolloffStarted', game, actorName, { rematch: true }));
  }
  function rematchHumans(room) {
    return room.players.filter(p => p.userId !== BOT_ID).map(p => p.userId);
  }
  socket.on('rematch', (_, ack) => {
    try {
      const room = getRoom();
      requireSeat(room);
      if (!room.game || room.game.phase !== 'over') throw new Error('current game is not over yet');
      if (room.players.length < 2) throw new Error('need at least 2 players');
      if (!room.rematch) {
        room.rematch = { fromId: socket.user.id, fromName: socket.user.username, yes: new Set([socket.user.id]) };
      } else {
        room.rematch.yes.add(socket.user.id);
      }
      ack({ ok: true });
      const humans = rematchHumans(room);
      if (humans.every(id => room.rematch.yes.has(id))) {
        startRematch(room, socket.user.username);
      } else {
        emitState(room, describeEvent('rematchProposed', room.game, socket.user.username, {}));
      }
    } catch (e) { ack({ ok: false, error: e.message }); }
  });

  socket.on('rematchDecline', (_, ack) => {
    try {
      const room = getRoom();
      requireSeat(room);
      if (room.rematch) {
        room.rematch = null;
        ack({ ok: true });
        emitState(room, describeEvent('rematchDeclined', room.game, socket.user.username, {}));
      } else {
        ack({ ok: true });
      }
    } catch (e) { ack({ ok: false, error: e.message }); }
  });

  socket.on('leaveRoom', (_, ack) => {
    try {
      const room = currentCode && rooms.get(currentCode);
      if (room && isStaleSocket(room)) { currentCode = null; ack({ ok: true }); return; }
      if (room) {
        socket.leave(room.code);
        if (room.solo) {
          // Leaving a solo game ends it at once: nobody else is in it.
          if (room.botTimer) clearTimeout(room.botTimer);
          if (room.abandonTimer) clearTimeout(room.abandonTimer);
          rooms.delete(room.code);
        } else {
        room.players = room.players.filter(p => p.userId !== socket.user.id);
        if (room.calls) delete room.calls[socket.user.id];
        if (room.players.length === 0) {
          rooms.delete(room.code);
        } else {
          if (room.hostId === socket.user.id) { room.formerHostId = socket.user.id; room.hostId = room.players[0].userId; }
          // If they leave mid-roll-off, drop them from the throwers; a lone
          // remaining thrower wins outright so the game never stalls.
          if (room.game && room.game.phase === 'rolloff' && room.game.rolloff) {
            const g = room.game;
            const idx = g.players.findIndex(p => p.id === socket.user.id);
            if (idx >= 0) {
              g.rolloff.contenders = g.rolloff.contenders.filter(i => i !== idx);
              delete g.rolloff.rolls[idx];
              if (g.rolloff.contenders.length === 1) {
                g.current = g.rolloff.contenders[0];
                g.phase = 'call'; // lone thrower won the toss — they call it
                g.rolloff = null;

              } else if (g.rolloff.contenders.length > 1) {
                engine.resolveRollOff(g);
              }
            }
          }
          passCallIfCallerLeft(room, socket.user.id);
          passCallIfCallerLeft(room, socket.user.id);
        // If their turn is abandoned mid-game, just pass it on.
          if (room.game && room.game.phase === 'play' &&
              room.game.players[room.game.current].id === socket.user.id) {
            clearCalls(room); // roller left: calls on their roll lapse
            room.game.turn = null;
            engine.nextTurn(room.game);
          }
          emitState(room, describeEvent('playerLeft', room.game, socket.user.username, {}));
        }
        }
      }
      currentCode = null;
      ack({ ok: true });
    } catch (e) { ack({ ok: false, error: e.message }); }
  });

  socket.on('disconnect', () => {
    if (lobbyNames.delete(socket.id)) broadcastLobby();
    // Keep it simple: treat like leaving (rejoin = new join).
    const room = currentCode && rooms.get(currentCode);
    if (room && isStaleSocket(room)) { currentCode = null; return; }
    if (room) {
      if (room.solo) {
        // Dropped connection in a solo game: keep the game so the player can
        // rejoin (same fix as multiplayer rejoin); delete it after 5 idle
        // minutes if they never come back. The computer keeps playing its
        // own turns meanwhile, and waits on the human's turns.
        if (room.abandonTimer) clearTimeout(room.abandonTimer);
        room.abandonTimer = setTimeout(() => {
          room.abandonTimer = null;
          // Only delete if the human is still gone. If they came back
          // on a live socket, the room is theirs — leave it alone.
          const human = room.players.find(p => p.userId !== BOT_ID);
          if (human && human.socketId && io.sockets.sockets.get(human.socketId)) return;
          if (room.botTimer) clearTimeout(room.botTimer);
          rooms.delete(room.code);
        }, 5 * 60 * 1000);
        currentCode = null;
        return;
      }
      room.players = room.players.filter(p => p.userId !== socket.user.id);
      if (room.players.length === 0) {
        rooms.delete(room.code);
      } else {
        if (room.hostId === socket.user.id) { room.formerHostId = socket.user.id; room.hostId = room.players[0].userId; }
        // If they leave mid-roll-off, drop them from the throwers; a lone
        // remaining thrower wins outright so the game never stalls.
        if (room.game && room.game.phase === 'rolloff' && room.game.rolloff) {
          const g = room.game;
          const idx = g.players.findIndex(p => p.id === socket.user.id);
          if (idx >= 0) {
            g.rolloff.contenders = g.rolloff.contenders.filter(i => i !== idx);
            delete g.rolloff.rolls[idx];
            if (g.rolloff.contenders.length === 1) {
              g.current = g.rolloff.contenders[0];
              g.phase = 'call'; // lone thrower won the toss — they call it
              g.rolloff = null;

            } else if (g.rolloff.contenders.length > 1) {
              engine.resolveRollOff(g);
            }
          }
        }
        if (room.game && room.game.phase === 'play' &&
            room.game.players[room.game.current].id === socket.user.id) {
          clearCalls(room); // roller dropped: calls on their roll lapse
          room.game.turn = null;
          engine.nextTurn(room.game);
        }
        emitState(room, describeEvent('playerLeft', room.game, socket.user.username, {}));
      }
    }
    currentCode = null;
  });
});

// Warm up Neon storage (creates tables on first run), but never let a
// storage problem keep the game itself from starting: if init has not
// finished in 10 seconds, start anyway — account actions retry init.
Promise.race([
  db.init(),
  new Promise(resolve => setTimeout(resolve, 10000)),
]).catch(e => console.error('storage init:', e.message)).finally(() => {
  server.listen(PORT, () => {
    console.log(`Farkle server listening on port ${PORT}`);
  });
});
