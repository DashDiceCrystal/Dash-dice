'use strict';

/**
 * Neon (Postgres) storage: accounts, sessions, persistent scores / levels.
 * Crystal's idea, 2026-12-31: "Render keep the game going we save the
 * players stats." Render runs the game; player accounts and stats live in
 * Neon, so a free-Render restart can no longer wipe them.
 *
 * The connection string comes ONLY from the DATABASE_URL environment
 * variable (set by Crystal in Render's dashboard). It is never in code
 * or on GitHub. If DATABASE_URL is missing or Neon is unreachable, the
 * game still runs — guest play and rooms are in memory — and account
 * actions fail with a plain message instead of crashing the server.
 * Storage is retried on the next account action, so it heals itself
 * when Neon comes back.
 *
 * Levels: 1 level per 5 games played. Each level unlocks dice skins
 * (cosmetic). From level 4 up, players may also pick any die they have
 * unlocked on the dice page (chosen_skin); the pick never affects luck.
 */

const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');

const DATABASE_URL = process.env.DATABASE_URL || '';
let pool = null;
let ready = false;
let initPromise = null;

function unavailableError() {
  const e = new Error('account storage is unavailable right now — guest play still works, please try again in a bit');
  e.code = 'DB_UNAVAILABLE';
  return e;
}

function getPool() {
  if (!DATABASE_URL) return null;
  if (!pool) {
    pool = new Pool({
      connectionString: DATABASE_URL,
      max: 5,
      connectionTimeoutMillis: 8000,
      idleTimeoutMillis: 30000,
    });
    // A dropped idle connection must never crash the game.
    pool.on('error', (e) => {
      console.error('Neon pool error (game continues):', e.message);
      ready = false;
    });
  }
  return pool;
}

/** Create tables if needed. Resolves true/false; never throws. */
async function init() {
  if (!DATABASE_URL) {
    console.warn('DATABASE_URL is not set — account storage OFF, guest play only.');
    ready = false;
    return false;
  }
  if (ready) return true;
  if (initPromise) return initPromise;
  initPromise = (async () => {
    try {
      const p = getPool();
      await p.query(`
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  username TEXT NOT NULL,
  pw_hash TEXT NOT NULL,
  games_played INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  total_points INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  chosen_skin TEXT,
  call_points INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS users_username_lower_idx
  ON users (lower(username));
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS game_history (
  id SERIAL PRIMARY KEY,
  played_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  winner_username TEXT NOT NULL,
  win_reason TEXT NOT NULL DEFAULT '',
  player_count INTEGER NOT NULL DEFAULT 0,
  scores_json TEXT NOT NULL DEFAULT '[]'
);
`);
      ready = true;
      console.log('Neon account storage ready — accounts and stats persist across restarts.');
      return true;
    } catch (e) {
      ready = false;
      console.error('Neon storage unavailable at startup (guest play continues):', e.message);
      return false;
    } finally {
      initPromise = null;
    }
  })();
  return initPromise;
}

function isReady() { return ready; }

/** Run a query, (re)initialising first if storage was down. */
async function query(text, params) {
  if (!ready) {
    const ok = await init();
    if (!ok) throw unavailableError();
  }
  try {
    return await getPool().query(text, params);
  } catch (e) {
    // Connection-level failures mark storage down so the next account
    // action retries init; ordinary SQL errors (e.g. unique username)
    // pass through untouched.
    if (e && (e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' ||
              e.code === 'ENOTFOUND' || e.code === 'ECONNRESET' ||
              e.code === '57P03' || e.code === '53300')) {
      ready = false;
      console.error('Neon query failed, storage marked down (game continues):', e.message);
      throw unavailableError();
    }
    throw e;
  }
}

// All dice skins. Looks are cosmetic only — never luck. `css` is the
// client-side class; `bg` is the representative color used for
// table-contrast math. Bonus dice unlock alongside the ladder dice.
// Each skin unlocks by level OR by Call the Roll points, whichever the
// player reaches first. The points ladder: early dice within a few games
// of calling rolls, Silver a long chase. Points only grow, so a points
// unlock is permanent.
const SKINS = [
  { name: 'Classic Ivory', unlockLevel: 1, callPoints: 0, css: 'skin-0', bg: '#ffffff' },
  { name: 'Street Crimson', unlockLevel: 2, callPoints: 250, css: 'skin-1', bg: '#ffd9d9' },
  { name: 'Midnight', unlockLevel: 3, callPoints: 750, css: 'skin-2', bg: '#1c1c2a' },
  { name: 'Emerald', unlockLevel: 4, callPoints: 1500, css: 'skin-3', bg: '#fff3c4' },
  { name: 'Camo', unlockLevel: 4, callPoints: 2000, css: 'skin-8', bg: '#4a5d23' },
  { name: 'Golden', unlockLevel: 5, callPoints: 3000, css: 'skin-4', bg: '#e8fbff' },
  { name: 'Neon Pink', unlockLevel: 5, callPoints: 4000, css: 'skin-9', bg: '#ff2e88' },
  { name: 'Royal Purple', unlockLevel: 6, callPoints: 5500, css: 'skin-5', bg: '#f3e8ff' },
  { name: 'Black Gold Marble', unlockLevel: 6, callPoints: 7000, css: 'skin-10', bg: '#111111' },
  { name: 'Diamond', unlockLevel: 7, callPoints: 9000, css: 'skin-6', bg: '#ffffff' },
  { name: 'Neon Blue', unlockLevel: 7, callPoints: 11000, css: 'skin-11', bg: '#00e5ff' },
  { name: 'Cosmic', unlockLevel: 8, callPoints: 14000, css: 'skin-7', bg: '#0f0c29' },
  { name: 'Neon Lime', unlockLevel: 8, callPoints: 17000, css: 'skin-12', bg: '#b6ff00' },
  { name: 'Sunset Orange', unlockLevel: 9, callPoints: 21000, css: 'skin-13', bg: '#ff7a00' },
  { name: 'Silver', unlockLevel: 10, callPoints: 26000, css: 'skin-14', bg: '#c0c0c0' },
];

// The original level ladder, kept exactly: a player's level die never
// changes out from under them when bonus dice are added.
const LADDER_SKINS = [
  'Classic Ivory', 'Street Crimson', 'Midnight', 'Emerald',
  'Golden', 'Royal Purple', 'Diamond', 'Cosmic',
];

function skinByName(name) {
  return SKINS.find(s => s.name === name) || null;
}

/** Games needed to reach the next level (levels advance every 5 games). */
function gamesToNextLevel(gamesPlayed) {
  return 5 - (Math.max(0, gamesPlayed) % 5);
}

function levelForGames(games) {
  return 1 + Math.floor(Math.max(0, games) / 5);
}

function skinForLevel(level) {
  return LADDER_SKINS[Math.min(Math.max(level, 1) - 1, LADDER_SKINS.length - 1)];
}

// A skin is unlocked by reaching its level OR its call-points total.
function skinUnlocked(skin, row, level) {
  return level >= skin.unlockLevel || (row.call_points || 0) >= skin.callPoints;
}

// The die a player actually rolls with: their chosen die when set and
// unlocked, otherwise their level die.
function effectiveSkin(row, level) {
  const chosen = row.chosen_skin && skinByName(row.chosen_skin);
  if (chosen && skinUnlocked(chosen, row, level)) return chosen.name;
  return skinForLevel(level);
}

function publicProfile(row) {
  const level = levelForGames(row.games_played);
  const next = SKINS.find(s => s.unlockLevel > level && !skinUnlocked(s, row, level));
  return {
    id: row.id,
    username: row.username,
    gamesPlayed: row.games_played,
    wins: row.wins,
    totalPoints: row.total_points,
    callPoints: row.call_points || 0,
    level,
    diceSkin: effectiveSkin(row, level),
    chosenSkin: row.chosen_skin || null,
    gamesToNextLevel: gamesToNextLevel(row.games_played),
    nextSkin: next ? next.name : null,
  };
}


/**
 * Record a finished game. entries: [{userId, username, score}].
 */
async function recordGameHistory(entries, winnerUsername, winReason) {
  const sorted = [...entries].sort((a, b) => b.score - a.score);
  await query(
    'INSERT INTO game_history (winner_username, win_reason, player_count, scores_json) VALUES ($1, $2, $3, $4)',
    [winnerUsername, winReason || '', sorted.length, JSON.stringify(sorted)]
  );
}

async function getRecentGames(limit = 10) {
  const { rows } = await query(
    'SELECT * FROM game_history ORDER BY id DESC LIMIT $1', [limit]
  );
  return rows.map(r => ({
    id: r.id,
    playedAt: r.played_at instanceof Date ? r.played_at.toISOString() : r.played_at,
    winner: r.winner_username,
    winReason: r.win_reason,
    playerCount: r.player_count,
    scores: JSON.parse(r.scores_json),
  }));
}

async function createUser(username, password) {
  const clean = String(username || '').trim();
  if (clean.length < 3 || clean.length > 20) throw new Error('username must be 3-20 characters');
  if (!/^[a-zA-Z0-9_]+$/.test(clean)) throw new Error('username: letters, numbers, underscore only');
  if (String(password || '').length < 6) throw new Error('password must be at least 6 characters');
  const pwHash = bcrypt.hashSync(password, 10);
  try {
    const { rows } = await query(
      'INSERT INTO users (username, pw_hash) VALUES ($1, $2) RETURNING *',
      [clean, pwHash]
    );
    return publicProfile(rows[0]);
  } catch (e) {
    if (e && e.code === '23505') throw new Error('username is taken');
    throw e;
  }
}

async function verifyUser(username, password) {
  const { rows } = await query(
    'SELECT * FROM users WHERE lower(username) = lower($1)',
    [String(username || '').trim()]
  );
  const row = rows[0];
  if (!row || !bcrypt.compareSync(password || '', row.pw_hash)) {
    throw new Error('invalid username or password');
  }
  return row;
}

/** Is this name a registered player's name? (guest impersonation guard) */
async function usernameTaken(name) {
  const { rows } = await query(
    'SELECT 1 FROM users WHERE lower(username) = lower($1) LIMIT 1',
    [String(name || '').trim()]
  );
  return rows.length > 0;
}

/** Pick a die on the dice page: only dice the player has unlocked. */
async function setChosenSkin(userId, skinName) {
  const skin = skinByName(String(skinName || '').trim());
  if (!skin) throw new Error('unknown dice');
  const { rows } = await query('SELECT * FROM users WHERE id = $1', [userId]);
  const row = rows[0];
  if (!row) throw new Error('user not found');
  const level = levelForGames(row.games_played);
  if (!skinUnlocked(skin, row, level)) {
    throw new Error(`${skin.name} dice unlock at Level ${skin.unlockLevel} or ${skin.callPoints.toLocaleString()} call points`);
  }
  const updated = await query(
    'UPDATE users SET chosen_skin = $1 WHERE id = $2 RETURNING *',
    [skin.name, userId]
  );
  return publicProfile(updated.rows[0]);
}

/** Award Call the Roll points; returns the account's new total. */
async function addCallPoints(userId, points) {
  const pts = Math.max(0, Math.floor(Number(points) || 0));
  if (pts > 0) {
    const { rows } = await query(
      'UPDATE users SET call_points = call_points + $1 WHERE id = $2 RETURNING call_points',
      [pts, userId]
    );
    return rows[0] ? rows[0].call_points : 0;
  }
  const { rows } = await query('SELECT call_points FROM users WHERE id = $1', [userId]);
  return rows[0] ? rows[0].call_points : 0;
}

async function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  await query('INSERT INTO sessions (token, user_id) VALUES ($1, $2)', [token, userId]);
  return token;
}

async function getUserByToken(token) {
  if (!token) return null;
  const { rows } = await query(
    'SELECT u.* FROM users u JOIN sessions s ON s.user_id = u.id WHERE s.token = $1',
    [token]
  );
  return rows[0] ? publicProfile(rows[0]) : null;
}

async function getUserRowById(id) {
  const { rows } = await query('SELECT * FROM users WHERE id = $1', [id]);
  return rows[0] ? publicProfile(rows[0]) : null;
}

/** Called when a game finishes. pointsByUserId: {userId: finalScore}. */
async function recordGameResult(pointsByUserId, winnerUserId) {
  if (!ready) {
    const ok = await init();
    if (!ok) throw unavailableError();
  }
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    for (const [userId, points] of Object.entries(pointsByUserId)) {
      await client.query(
        'UPDATE users SET games_played = games_played + 1, total_points = total_points + $1, wins = wins + $2 WHERE id = $3',
        [points, Number(userId) === Number(winnerUserId) ? 1 : 0, userId]
      );
    }
    await client.query('COMMIT');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* already broken */ }
    throw e;
  } finally {
    client.release();
  }
}

/** Last-roll wins: games this player won in the final round. */
async function countFinalRoundWins(username) {
  const { rows } = await query(
    "SELECT COUNT(*)::int AS n FROM game_history WHERE lower(winner_username) = lower($1) AND win_reason = 'finalRound'",
    [String(username || '').trim()]
  );
  return rows[0] ? rows[0].n : 0;
}

async function leaderboard(limit = 20) {
  const { rows } = await query(
    'SELECT * FROM users ORDER BY wins DESC, total_points DESC LIMIT $1', [limit]
  );
  return rows.map(publicProfile);
}

module.exports = {
  init,
  isReady,
  createUser,
  verifyUser,
  usernameTaken,
  createSession,
  getUserByToken,
  getUserRowById,
  recordGameResult,
  recordGameHistory,
  countFinalRoundWins,
  getRecentGames,
  leaderboard,
  levelForGames,
  skinForLevel,
  gamesToNextLevel,
  SKINS,
  setChosenSkin,
  addCallPoints,
  skinUnlocked,
};
