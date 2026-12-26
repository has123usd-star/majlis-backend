const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const prisma = require('./prisma');

const router = express.Router();
const JWT_SECRET = process.env.JWT_SECRET || 'voice_royal_super_secret_key_998877';

function sanitizeUser(user) {
  if (!user) return null;
  const { passwordHash, ...safe } = user;
  return safe;
}

// Middleware: التحقق من تسجيل الدخول
async function requireAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'يجب تسجيل الدخول أولاً' });

    const decoded = jwt.verify(token, JWT_SECRET);
    const user = await prisma.user.findUnique({ where: { id: decoded.id } });

    if (!user) return res.status(401).json({ error: 'الحساب غير موجود' });
    if (user.isBanned) return res.status(403).json({ error: 'هذا الحساب محظور' });

    req.user = user;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'انتهت الجلسة، سجل دخول مرة أخرى' });
  }
}

// Middleware: التحقق من صلاحية الأدمن
function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'ADMIN') {
    return res.status(403).json({ error: 'غير مصرح: هذه الصفحة للأدمن فقط' });
  }
  next();
}

// إنشاء حساب جديد
router.post('/register', async (req, res) => {
  try {
    const { username, password, displayName } = req.body;
    if (!username || !password) {
      return res.status(400).json({ error: 'اسم المستخدم وكلمة المرور مطلوبان' });
    }

    const cleanUser = String(username).trim().toLowerCase();
    const exists = await prisma.user.findUnique({ where: { username: cleanUser } });
    if (exists) return res.status(400).json({ error: 'اسم المستخدم مسجل بالفعل' });

    const lastUser = await prisma.user.findFirst({ orderBy: { uid: 'desc' } });
    const nextUid = (lastUser?.uid || 100000) + 1;
    const passwordHash = await bcrypt.hash(String(password), 10);

    const user = await prisma.$transaction(async (tx) => {
      const created = await tx.user.create({
        data: {
          uid: nextUid,
          username: cleanUser,
          displayName: (displayName || cleanUser).trim(),
          passwordHash,
          coins: 2000n,
        },
      });

      await tx.walletTransaction.create({
        data: {
          userId: created.id,
          type: 'ADMIN_GRANT_COINS',
          currency: 'COINS',
          amount: 2000n,
          balanceAfter: 2000n,
          note: 'هدية الترحيب عند التسجيل',
        },
      });

      return created;
    });

    const token = jwt.sign({ id: user.id, role: user.role }, JWT_SECRET, { expiresIn: '30d' });
    res.json({ token, user: sanitizeUser(user) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// تسجيل الدخول
router.post('/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ error: 'أدخل اسم المستخدم وكلمة المرور' });
    }

    const cleanUser = String(username).trim().toLowerCase();
    const user = await prisma.user.findUnique({
      where: { username: cleanUser },
      include: {
        activeEntry: true,
        hostProfile: true,
        agentProfile: true,
      },
    });

    if (!user || !(await bcrypt.compare(String(password), user.passwordHash))) {
      return res.status(401).json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة' });
    }
    if (user.isBanned) return res.status(403).json({ error: 'هذا الحساب محظور' });

    const token = jwt.sign({ id: user.id, role: user.role }, JWT_SECRET, { expiresIn: '30d' });
    res.json({ token, user: sanitizeUser(user) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// بيانات المستخدم الحالي
router.get('/me', requireAuth, async (req, res) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      include: {
        activeEntry: true,
        userEntries: { include: { entry: true } },
        hostProfile: true,
        agentProfile: true,
        familyMembership: { include: { family: true } },
      },
    });
    res.json(sanitizeUser(user));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = { router, requireAuth, requireAdmin, JWT_SECRET };