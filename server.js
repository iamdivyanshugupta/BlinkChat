const express = require('express');
const app = express();
const http = require('http').createServer(app);
const jwt = require('jsonwebtoken'); // ✅ Import JWT

// ✅ Add CORS support for Render
const io = require('socket.io')(http, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const bcrypt = require('bcrypt');

const PORT = process.env.PORT || 3000;
const SALT_ROUNDS = 10;
const SECRET_KEY = process.env.JWT_SECRET || 'your-secret-key-change-this'; // ✅ Secret Key
if (!process.env.JWT_SECRET) {
  console.warn('WARNING: JWT_SECRET is not set. Using insecure default secret. Set JWT_SECRET in your environment variables.');
}

// Lightweight in-memory rate limiter for auth endpoints (no extra dependency needed)
const AUTH_RATE_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const AUTH_RATE_MAX = 20;
const authAttempts = new Map(); // ip -> { count, resetAt }

setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of authAttempts.entries()) {
    if (now >= entry.resetAt) authAttempts.delete(ip);
  }
}, 5 * 60 * 1000).unref();

function authRateLimiter(req, res, next) {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  const now = Date.now();
  const entry = authAttempts.get(ip);

  if (!entry || now >= entry.resetAt) {
    authAttempts.set(ip, { count: 1, resetAt: now + AUTH_RATE_WINDOW_MS });
    return next();
  }

  if (entry.count >= AUTH_RATE_MAX) {
    const retryAfterSec = Math.ceil((entry.resetAt - now) / 1000);
    res.set('Retry-After', String(retryAfterSec));
    return res.status(429).json({
      success: false,
      message: 'Too many authentication attempts. Please try again later.'
    });
  }

  entry.count += 1;
  next();
}

function authenticateHttp(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return res.status(401).json({ success: false, message: 'Missing or invalid authorization header.' });
  }
  jwt.verify(match[1], SECRET_KEY, (err, decoded) => {
    if (err) return res.status(401).json({ success: false, message: 'Invalid or expired token.' });
    req.user = decoded;
    next();
  });
}

const USERNAME_REGEX = /^[a-zA-Z0-9_.-]{3,30}$/;

// Middleware
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

// ✅ Lightweight Health Check (for UptimeRobot / cron-job.org)
app.get('/health', (req, res) => {
  res.status(200).json({ ok: true, uptime: Math.floor(process.uptime()) });
});

// ✅ Verify current JWT token
app.get('/me', authenticateHttp, (req, res) => {
  res.json({ success: true, username: req.user.username });
});

// SQLite Setup
const db = new sqlite3.Database('messages.db', (err) => {
  if (err) return console.error(err.message);
  console.log('Connected to SQLite');
});

// ✅ Initialize Tables (Messages & Users)
db.serialize(() => {
  db.run(`CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sender TEXT,
    recipient TEXT,
    msg TEXT,
    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
    read INTEGER DEFAULT 0
  )`);

  // Migration: add `read` column if it doesn't exist (for existing DBs)
  db.run(`ALTER TABLE messages ADD COLUMN read INTEGER DEFAULT 0`, (err) => {
    if (err && !err.message.includes('duplicate column')) {
      console.error('Migration error:', err.message);
    }
  });

  db.run(`CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE,
    password TEXT
  )`);
});

// ✅ Signup (SQLite)
app.post('/signup', authRateLimiter, async (req, res) => {
  const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';

  if (!username || !password) {
    return res.status(400).json({ success: false, message: 'Username and password are required.' });
  }
  if (!USERNAME_REGEX.test(username)) {
    return res.status(400).json({
      success: false,
      message: 'Username must be 3-30 characters and contain only letters, numbers, _, ., or -.'
    });
  }
  if (password.length < 6) {
    return res.status(400).json({
      success: false,
      message: 'Password must be at least 6 characters long.'
    });
  }

  try {
    const hashedPassword = await bcrypt.hash(password, SALT_ROUNDS);
    db.run(`INSERT INTO users (username, password) VALUES (?, ?)`, [username, hashedPassword], function (err) {
      if (err) {
        if (err.message.includes('UNIQUE constraint failed')) {
          return res.status(409).json({ success: false, message: 'Username already exists.' });
        }
        return res.status(500).json({ success: false, message: 'Database error.' });
      }
      // Issue token on signup
      const token = jwt.sign({ username }, SECRET_KEY, { expiresIn: '24h' });
      res.json({ success: true, message: 'User registered successfully.', token, username });
    });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Server error during signup.' });
  }
});

// ✅ Login (SQLite + JWT)
app.post('/login', authRateLimiter, (req, res) => {
  const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!username || !password) {
    return res.status(400).json({ success: false, message: 'Username and password are required.' });
  }

  db.get(`SELECT * FROM users WHERE username = ?`, [username], async (err, user) => {
    if (err) return res.status(500).json({ success: false, message: 'Database error.' });
    if (!user) return res.status(401).json({ success: false, message: 'Invalid credentials.' });

    const match = await bcrypt.compare(password, user.password);
    if (match) {
      const token = jwt.sign({ username: user.username }, SECRET_KEY, { expiresIn: '24h' });
      res.json({ success: true, message: 'Login successful.', token, username: user.username });
    } else {
      res.status(401).json({ success: false, message: 'Invalid credentials.' });
    }
  });
});

// Track connected users across multiple devices/tabs: Map<username, Set<socketId>>
const connectedUsers = new Map();

function addUserSocket(username, socketId) {
  let sockets = connectedUsers.get(username);
  const isFirstSocket = !sockets || sockets.size === 0;
  if (!sockets) {
    sockets = new Set();
    connectedUsers.set(username, sockets);
  }
  sockets.add(socketId);
  return isFirstSocket;
}

function removeUserSocket(username, socketId) {
  const sockets = connectedUsers.get(username);
  if (!sockets || !sockets.has(socketId)) return { removed: false, isLast: false };
  sockets.delete(socketId);
  if (sockets.size === 0) {
    connectedUsers.delete(username);
    return { removed: true, isLast: true };
  }
  return { removed: true, isLast: false };
}

function emitToUser(username, event, payload) {
  const sockets = connectedUsers.get(username);
  if (!sockets) return;
  for (const sid of sockets) {
    io.to(sid).emit(event, payload);
  }
}

function getOnlineUsernames() {
  return Array.from(connectedUsers.keys());
}

// ✅ Socket Middleware for Auth
io.use((socket, next) => {
  const token = socket.handshake.auth.token;
  if (!token) return next(new Error('Authentication error'));

  jwt.verify(token, SECRET_KEY, (err, decoded) => {
    if (err) return next(new Error('Authentication error'));
    socket.user = decoded; // Attach user info to socket
    next();
  });
});

// Socket.io Chat Logic
io.on('connection', (socket) => {
  const username = socket.user.username; // Trusted username from JWT
  console.log(`User connected: ${username} (${socket.id})`);

  // Multi-device join logic
  const isFirstConnection = addUserSocket(username, socket.id);
  if (isFirstConnection) {
    io.emit('user joined', username);
  }
  io.emit('online users', getOnlineUsernames());

  socket.on('request chat history', ({ recipient } = {}) => {
    const sender = socket.user.username;
    if (!recipient || typeof recipient !== 'string') return;

    // Step 1: Mark all unread messages FROM recipient→sender as read
    db.run(
      `UPDATE messages SET read = 1 WHERE sender = ? AND recipient = ? AND read = 0`,
      [recipient, sender],
      function (err) {
        if (err) return console.error('DB Update Error:', err.message);

        // Notify all of sender's sockets that their messages were read
        if (this.changes > 0) {
          emitToUser(recipient, 'messages read', { by: sender });
        }

        // Step 2: Fetch newest 50 messages AFTER the update, then restore chronological order
        db.all(
          `SELECT id, sender, recipient, msg, timestamp, read FROM messages
           WHERE (sender = ? AND recipient = ?) OR (sender = ? AND recipient = ?)
           ORDER BY id DESC LIMIT 50`,
          [sender, recipient, recipient, sender],
          (err2, rows) => {
            if (err2) return console.error('DB Query Error:', err2.message);
            socket.emit('chat history', rows.reverse());
          }
        );
      }
    );
  });

  // Dedicated event: recipient explicitly marks a message (or all) as read
  // Called when a real-time message arrives and the recipient is already viewing that chat
  socket.on('mark read', ({ from } = {}) => {
    const reader = socket.user.username;
    if (!from || typeof from !== 'string') return;
    db.run(
      `UPDATE messages SET read = 1 WHERE sender = ? AND recipient = ? AND read = 0`,
      [from, reader],
      function (err) {
        if (err) return console.error('DB Update Error (mark read):', err.message);
        if (this.changes > 0) {
          emitToUser(from, 'messages read', { by: reader });
        }
      }
    );
  });

  socket.on('private message', ({ recipient, msg } = {}) => {
    const sender = socket.user.username; // Enforce sender identity
    if (!recipient || typeof recipient !== 'string' || typeof msg !== 'string') return;
    const cleanMsg = msg.trim();
    if (!cleanMsg) return;

    const now = new Date();
    // UTC timestamp for consistency
    const timestamp = now.toISOString().replace('T', ' ').substring(0, 19);

    db.run(
      `INSERT INTO messages (sender, recipient, msg, timestamp, read) VALUES (?, ?, ?, ?, 0)`,
      [sender, recipient, cleanMsg, timestamp],
      function (err) {
        if (err) return console.error('DB Insert Error:', err.message);

        const payload = { id: this.lastID, sender, recipient, msg: cleanMsg, timestamp, read: 0 };

        // Deliver to all active sockets of sender and recipient (keeps Web + Android in sync)
        emitToUser(sender, 'private message', payload);
        if (recipient !== sender) {
          emitToUser(recipient, 'private message', payload);
        }
      }
    );
  });

  socket.on('typing', ({ recipient } = {}) => {
    const sender = socket.user.username;
    if (!recipient || typeof recipient !== 'string') return;
    emitToUser(recipient, 'typing', { sender, recipient });
  });

  socket.on('stop typing', ({ recipient } = {}) => {
    const sender = socket.user.username;
    if (!recipient || typeof recipient !== 'string') return;
    emitToUser(recipient, 'stop typing', { sender, recipient });
  });

  socket.on('manual logout', () => {
    disconnectUser(socket.id);
  });

  socket.on('disconnect', () => {
    disconnectUser(socket.id);
  });

  function disconnectUser(socketId) {
    const { removed, isLast } = removeUserSocket(username, socketId);
    if (!removed) return;
    if (isLast) {
      console.log(`User disconnected: ${username}`);
      io.emit('user left', username);
    }
    io.emit('online users', getOnlineUsernames());
  }
});

http.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
