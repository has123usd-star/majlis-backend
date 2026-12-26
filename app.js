require('dotenv').config();
const path = require('path');
const http = require('http');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');

const prisma = require('./prisma');
const { router: authRouter } = require('./auth');
const adminRoutes = require('./admin.routes');
const appRoutes = require('./app.routes');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
});

app.set('io', io);
app.use(cors());
app.use(express.json());

// مسارات الـ API
app.get('/api/health', (req, res) => res.json({ ok: true, service: 'Voice Royal API' }));
app.use('/api/auth', authRouter);
app.use('/api/admin', adminRoutes);
app.use('/api', appRoutes);

// لوحة تحكم الأدمن
app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'admin.html'));
});

app.get('/', (req, res) => {
  res.redirect('/admin');
});

// Socket.IO للغرف والدخوليات والشات اللحظي
io.on('connection', (socket) => {
  socket.on('auth:bind', (userId) => {
    if (userId) socket.join(`user:${userId}`);
  });

  socket.on('room:join', async ({ roomId, user }) => {
    if (!roomId) return;
    socket.join(`room:${roomId}`);
    socket.data.roomId = roomId;

    try {
      await prisma.room.update({
        where: { id: roomId },
        data: { onlineCount: { increment: 1 } },
      });
    } catch (_) {}

    io.to(`room:${roomId}`).emit('room:user_entered', {
      user,
      entryEffect: user?.activeEntry || null,
    });
  });

  socket.on('room:leave', async ({ roomId }) => {
    if (!roomId) return;
    socket.leave(`room:${roomId}`);
    socket.data.roomId = null;

    try {
      await prisma.room.updateMany({
        where: { id: roomId, onlineCount: { gt: 0 } },
        data: { onlineCount: { decrement: 1 } },
      });
    } catch (_) {}
  });

  socket.on('room:chat', ({ roomId, user, message }) => {
    if (!roomId || !message) return;
    io.to(`room:${roomId}`).emit('room:chat_message', {
      user,
      message,
      createdAt: new Date().toISOString(),
    });
  });

  socket.on('disconnect', async () => {
    const roomId = socket.data.roomId;
    if (roomId) {
      try {
        await prisma.room.updateMany({
          where: { id: roomId, onlineCount: { gt: 0 } },
          data: { onlineCount: { decrement: 1 } },
        });
      } catch (_) {}
    }
  });
});

const PORT = process.env.PORT || 4000;
server.listen(PORT, () => {
  console.log(`🚀 Server running on http://localhost:${PORT}`);
  console.log(`👑 Admin Panel: http://localhost:${PORT}/admin`);
});