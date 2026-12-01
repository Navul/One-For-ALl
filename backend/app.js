const path = require('path');
const fs = require('fs');
console.log('Current working directory:', process.cwd());

// Load environment variables
require('dotenv').config({ path: path.resolve(__dirname, '.env') });

const vercelProductionUrl = process.env.VERCEL_PROJECT_PRODUCTION_URL
    ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
    : null;
const vercelPreviewUrl = process.env.VERCEL_URL
    ? `https://${process.env.VERCEL_URL}`
    : null;

// Dynamic CLIENT_URL configuration based on environment
let CLIENT_URL;
if (process.env.NODE_ENV === 'production' || process.env.VERCEL) {
    CLIENT_URL =
        process.env.CLIENT_URL ||
        vercelProductionUrl ||
        vercelPreviewUrl ||
        process.env.RENDER_EXTERNAL_URL ||
        'https://one-for-all-6lpg.onrender.com';
} else {
    CLIENT_URL = process.env.CLIENT_URL || 'http://localhost:3000';
}

process.env.CLIENT_URL = CLIENT_URL;

console.log(`🌍 Environment: ${process.env.NODE_ENV}`);
console.log(`🔗 Client URL: ${CLIENT_URL}`);

const express = require('express');
const session = require('express-session');
const cors = require('cors');
const http = require('http');
const socketIo = require('socket.io');
const connectDB = require('./config/db');

const app = express();
app.set('trust proxy', 1);

const server = http.createServer(app);

// Allowed origins for Express and Socket.IO
const allowedOrigins = [
    process.env.CLIENT_URL,
    vercelProductionUrl,
    vercelPreviewUrl,
    process.env.RENDER_EXTERNAL_URL,
    'http://localhost:3000',
    'http://localhost:3002',
    'https://one-for-all-6lpg.onrender.com',
    'https://one-for-all-8u10.onrender.com'
].filter(Boolean);

const corsOriginHandler = (origin, callback) => {
  if (!origin) return callback(null, true);

  const normalizedOrigin = origin.trim().replace(/\/+$/, '');

  // Allow local frontend dev server and CRA proxy origins in development
  if (
    process.env.NODE_ENV !== 'production' &&
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(normalizedOrigin)
  ) {
    return callback(null, true);
  }

  // Allow configured production origins (supports strings and RegExp patterns)
  const isAllowed = allowedOrigins.some((allowed) => {
    if (allowed instanceof RegExp) return allowed.test(normalizedOrigin);
    if (typeof allowed === 'string') {
      const normalizedAllowed = allowed.trim().replace(/^["']|["']$/g, '').replace(/\/+$/, '');
      return normalizedAllowed === normalizedOrigin;
    }
    return false;
  });

  if (isAllowed) {
    return callback(null, true);
  }

  console.error('? CORS blocked origin:', origin, '| Allowed:', allowedOrigins);
  return callback(new Error(`Not allowed by CORS: ${origin}`));
};

const io = socketIo(server, {
    path: '/api/socket.io',
    cors: {
        origin: corsOriginHandler,
        credentials: true
    }
});

// Enable CORS before routes and session middleware
app.use(cors({
    origin: corsOriginHandler,
    credentials: true
}));

// Request origin logging
app.use((req, res, next) => {
    console.log(`🌐 ${req.method} ${req.url} - Origin: ${req.headers.origin} - ${new Date().toISOString()}`);
    next();
});

const PORT = process.env.PORT || 5000;

// --- Real-time instant services: global user presence tracking ---
const onlineUsers = {};
const InstantServiceRequest = require('./models/instantServiceRequest');
const openRequests = {};
const { v4: uuidv4 } = require('uuid');

let requestsLoaded = false;

async function loadActiveRequestsFromDB() {
    const activeRequests = await InstantServiceRequest.find({
        status: { $in: ['open', 'accepted'] }
    });

    console.log(`📋 Loading ${activeRequests.length} active instant service requests from database...`);

    for (const dbRequest of activeRequests) {
        openRequests[dbRequest.requestId] = {
            id: dbRequest.requestId,
            type: dbRequest.type,
            details: dbRequest.details,
            phone: dbRequest.phone,
            lat: dbRequest.location.lat,
            lng: dbRequest.location.lng,
            clientId: dbRequest.client.socketId,
            clientName: dbRequest.client.name,
            status: dbRequest.status,
            acceptedBy: dbRequest.provider ? {
                providerId: dbRequest.provider.socketId,
                providerName: dbRequest.provider.name
            } : null,
            createdAt: dbRequest.createdAt.getTime()
        };
    }

    console.log(`✅ Loaded ${Object.keys(openRequests).length} requests into memory cache`);
}

async function ensureReady() {
    await connectDB();

    if (!requestsLoaded) {
        try {
            await loadActiveRequestsFromDB();
            requestsLoaded = true;
        } catch (error) {
            console.error('Error loading requests from database:', error.message);
        }
    }
}

io.use((socket, next) => {
    ensureReady()
        .then(() => next())
        .catch((err) => {
            console.error('❌ Socket DB init failed:', err.message);
            next(new Error('Database unavailable'));
        });
});

// Chat controller for persistent chat
const chatController = require('./controllers/chatController');

// Make io globally available for notificationController
global.io = io;

io.on('connection', (socket) => {
    console.log('👤 User connected:', socket.id);

    socket.on('authenticate', ({ userId }) => {
        socket.userId = userId;
        socket.join(`user_${userId}`);
        console.log(`🔐 User ${userId} authenticated on socket ${socket.id}`);
    });

    socket.on('notification:join', ({ userId }) => {
        socket.userId = userId;
        socket.join(`user_${userId}`);
        socket.join(`notifications_${userId}`);
        console.log(`📩 User ${userId} joined notification room notifications_${userId}`);
    });

    socket.on('notification:leave', ({ userId }) => {
        socket.leave(`user_${userId}`);
        socket.leave(`notifications_${userId}`);
        console.log(`📩 User ${userId} left notification room`);
    });

    // --- CHAT SYSTEM (persistent) ---
    socket.on('chat:join', ({ bookingId }) => {
        if (bookingId) {
            socket.join(`chat_${bookingId}`);
        }
    });

    socket.on('chat:leave', ({ bookingId }) => {
        if (bookingId) {
            socket.leave(`chat_${bookingId}`);
        }
    });

    socket.on('chat:message', async ({ bookingId, from, to, message }) => {
        console.log('[SOCKET] chat:message', { bookingId, from, to, message });
        if (!bookingId || !from || !to || !message) return;

        const msgData = {
            bookingId,
            from,
            to,
            message,
            timestamp: new Date()
        };

        try {
            const savedMsg = await chatController.saveMessage(msgData);
            io.to(`chat_${bookingId}`).emit('chat:message', savedMsg);

            const { createNotification } = require('./controllers/notificationController');
            await createNotification({
                userId: to.id,
                title: 'New Message',
                message: `${from.name} sent you a message: "${message.substring(0, 50)}${message.length > 50 ? '...' : ''}"`,
                type: 'chat',
                relatedId: bookingId,
                relatedModel: 'Booking',
                data: {
                    bookingId,
                    fromUser: from,
                    messageContent: message
                }
            });

            const chatPayload = {
                type: 'chat',
                title: 'New Message',
                message: `${from.name} sent you a message: "${message.substring(0, 50)}${message.length > 50 ? '...' : ''}"`,
                bookingId,
                from,
                timestamp: msgData.timestamp
            };

            io.to(`notifications_${to.id}`).emit('notification:chat', chatPayload);

            io.sockets.sockets.forEach((s) => {
                if (s.userId === to.id || s.id === to.id) {
                    s.emit('notification:chat', chatPayload);
                }
            });
        } catch (err) {
            console.error('Error saving chat message:', err);
        }
    });

    socket.on('chat:history', async ({ bookingId }, callback) => {
        if (!bookingId) return callback([]);
        try {
            const history = await chatController.getChatHistory(bookingId);
            callback(history);
        } catch (err) {
            callback([]);
        }
    });

    socket.on('request:complete', async ({ requestId }, callback) => {
        try {
            const req = openRequests[requestId];
            if (!req || req.status !== 'accepted') {
                if (callback) callback({ success: false, message: 'Request not found or not accepted.' });
                return;
            }

            await InstantServiceRequest.findOneAndUpdate(
                { requestId },
                { status: 'completed', completedAt: new Date() }
            );

            req.status = 'completed';
            broadcastRequests();

            if (callback) callback({ success: true });
        } catch (error) {
            console.error('Error completing instant service request:', error);
            if (callback) callback({ success: false, message: 'Failed to complete request' });
        }
    });

    function broadcastUsers() {
        io.emit('users:update', Object.values(onlineUsers));
    }

    socket.on('user:location', (data) => {
        onlineUsers[socket.id] = {
            id: socket.id,
            ...data
        };
        broadcastUsers();
    });

    // --- INSTANT SERVICE REQUESTS LOGIC ---
    function broadcastRequests() {
        io.sockets.sockets.forEach((s) => {
            const providerId = s.id;
            const requests = Object.values(openRequests).filter((r) =>
                r.status === 'open' ||
                (r.status === 'accepted' && r.acceptedBy && r.acceptedBy.providerId === providerId)
            );
            s.emit('requests:update', requests);
        });
        io.emit('requests:update', Object.values(openRequests));
    }

    socket.on('request:post', async (data, callback) => {
        try {
            if (!data.phone || typeof data.phone !== 'string' || data.phone.trim().length < 6) {
                if (callback) callback({ success: false, message: 'Phone number required.' });
                return;
            }

            const details = data.details && data.details.trim()
                ? data.details.trim()
                : `${data.type} service request`;

            const requestId = uuidv4();

            const instantServiceRequest = new InstantServiceRequest({
                requestId,
                type: data.type,
                details,
                phone: data.phone,
                location: { lat: data.lat, lng: data.lng },
                client: { socketId: data.clientId, name: data.clientName },
                status: 'open'
            });

            await instantServiceRequest.save();

            openRequests[requestId] = {
                id: requestId,
                type: data.type,
                details,
                phone: data.phone,
                lat: data.lat,
                lng: data.lng,
                clientId: data.clientId,
                clientName: data.clientName,
                status: 'open',
                acceptedBy: null,
                createdAt: Date.now()
            };

            broadcastRequests();

            if (callback) callback({ success: true, id: requestId });
        } catch (error) {
            console.error('Error creating instant service request:', error);
            if (callback) callback({ success: false, message: 'Failed to create request' });
        }
    });

    socket.on('request:accept', async ({ requestId, providerId, providerName }, callback) => {
        try {
            const req = openRequests[requestId];
            if (!req || req.status !== 'open') {
                if (callback) callback({ success: false, message: 'Request already accepted or not found.' });
                return;
            }

            const dbRequest = await InstantServiceRequest.findOneAndUpdate(
                { requestId, status: 'open' },
                {
                    status: 'accepted',
                    acceptedAt: new Date(),
                    provider: { socketId: providerId, name: providerName }
                },
                { new: true }
            );

            if (!dbRequest) {
                if (callback) callback({ success: false, message: 'Request not found or already accepted.' });
                return;
            }

            req.status = 'accepted';
            req.acceptedBy = { providerId, providerName };

            broadcastRequests();
            io.to(req.clientId).emit('request:accepted', { ...req });

            if (callback) callback({ success: true });
        } catch (error) {
            console.error('Error accepting instant service request:', error);
            if (callback) callback({ success: false, message: 'Failed to accept request' });
        }
    });

    socket.on('requests:get', () => {
        const providerId = socket.id;
        const requests = Object.values(openRequests).filter((r) =>
            r.status === 'open' ||
            (r.status === 'accepted' && r.acceptedBy && r.acceptedBy.providerId === providerId)
        );
        socket.emit('requests:update', requests);
    });

    socket.on('disconnect', () => {
        console.log('👤 User disconnected:', socket.id);
        delete onlineUsers[socket.id];
        broadcastUsers();
    });
});

// Session middleware
app.use(session({
    secret: process.env.SESSION_SECRET || 'your-secret-key-change-in-production',
    resave: false,
    saveUninitialized: false,
    cookie: {
        secure: process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL),
        httpOnly: true,
        maxAge: 24 * 60 * 60 * 1000
    }
}));

// Body parsing middleware
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Serve static files from React build
const possibleBuildPaths = [
    path.join(__dirname, '../frontend/build'),
    path.join(__dirname, '../../frontend/build'),
    path.join(process.cwd(), 'frontend/build'),
    path.join(__dirname, '../build'),
    path.join(process.cwd(), 'build')
];

let buildPath = null;
for (const tryPath of possibleBuildPaths) {
    if (fs.existsSync(tryPath) && fs.existsSync(path.join(tryPath, 'index.html'))) {
        buildPath = tryPath;
        break;
    }
}

if (buildPath) {
    console.log('✅ Build directory found at:', buildPath);
    app.use(express.static(buildPath, {
        maxAge: '1d',
        setHeaders: (res, filePath) => {
            if (filePath.endsWith('.js')) {
                res.setHeader('Content-Type', 'application/javascript');
            } else if (filePath.endsWith('.css')) {
                res.setHeader('Content-Type', 'text/css');
            } else if (filePath.endsWith('.html')) {
                res.setHeader('Content-Type', 'text/html');
            } else if (filePath.endsWith('.json')) {
                res.setHeader('Content-Type', 'application/json');
            }
        }
    }));
} else {
    console.log('ℹ️ No local frontend build directory found (expected on Vercel where frontend is served separately)');
}

// Ensure MongoDB is connected before handling API requests
app.use('/api', async (req, res, next) => {
    try {
        await ensureReady();
        next();
    } catch (err) {
        console.error('❌ Database startup failed:', err.message);
        res.status(503).json({
            error: 'Database unavailable',
            details: err.message
        });
    }
});

// Routes
const serviceRoutes = require('./routes/serviceRoutes');
const authRoutes = require('./routes/authRoutes');
const bookingRoutes = require('./routes/bookingRoutes');
const locationRoutes = require('./routes/locationRoutes');
const debugRoutes = require('./routes/debugRoutes');
const negotiationRoutes = require('./routes/negotiationRoutes');
const notificationRoutes = require('./routes/notificationRoutes');
const instantServiceRoutes = require('./routes/instantServiceRoutes');
const adminRoutes = require('./routes/adminRoutes');
const chatRoutes = require('./routes/chatRoutes');
const reviewRoutes = require('./routes/reviewRoutes');

console.log('🚀 Loading routes...');
serviceRoutes(app);
app.use('/api/auth', authRoutes);
app.use('/api/bookings', bookingRoutes);
app.use('/api/location', locationRoutes);
app.use('/api/debug', debugRoutes);
app.use('/api/negotiations', negotiationRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/instant-services', instantServiceRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/reviews', reviewRoutes);
console.log('✅ All routes loaded successfully');

// Test endpoints
app.get('/test', (req, res) => {
    res.json({ success: true, message: 'Server is working!' });
});

app.get('/api/cors-test', (req, res) => {
    res.json({
        success: true,
        message: 'CORS is working!',
        origin: req.headers.origin,
        clientUrl: process.env.CLIENT_URL,
        timestamp: new Date().toISOString()
    });
});

app.get('/api/notifications/direct-test', (req, res) => {
    res.json({ success: true, message: 'Direct notification endpoint working!', timestamp: new Date().toISOString() });
});

app.post('/api/bookings/test-post', (req, res) => {
    res.json({ success: true, message: 'POST endpoint is working!' });
});

app.get('/api/auth/test', (req, res) => {
    res.json({ success: true, message: 'Auth routes are accessible!' });
});

// API 404 handler
app.use('/api', (req, res) => {
    res.status(404).json({ error: 'API endpoint not found', path: req.path });
});

// Catch-all handler for React client-side routing (Render / local)
app.use((req, res) => {
    if (req.method === 'GET' && !req.path.startsWith('/api/')) {
        const staticExtensions = ['.js', '.css', '.png', '.jpg', '.jpeg', '.gif', '.ico', '.svg', '.woff', '.woff2', '.ttf', '.eot', '.map'];
        const isStaticFile = staticExtensions.some((ext) => req.path.toLowerCase().endsWith(ext));

        if (isStaticFile) {
            res.status(404).send('Static file not found');
            return;
        }

        if (buildPath) {
            res.sendFile(path.join(buildPath, 'index.html'));
        } else {
            res.status(404).send('Frontend build not found - build path not configured');
        }
    } else {
        res.status(404).json({ error: 'Endpoint not found', method: req.method, path: req.path });
    }
});

if (require.main === module) {
    ensureReady()
        .then(() => {
            server.listen(PORT, '0.0.0.0', () => {
                console.log(`🚀 Server is running on port ${PORT}`);
                console.log('📡 Socket.IO enabled for real-time instant services');
            });
        })
        .catch((err) => {
            console.error('Server startup failed because MongoDB is unavailable:', err.message);
            process.exit(1);
        });
}

module.exports = app;