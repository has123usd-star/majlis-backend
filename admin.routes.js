const express = require('express');
const prisma = require('./prisma');
const { requireAuth, requireAdmin } = require('./auth');

const router = express.Router();
router.use(requireAuth, requireAdmin);

// 1. إحصائيات لوحة التحكم + أحدث 50 تحويلة
router.get('/dashboard', async (req, res) => {
  try {
    const [usersCount, roomsCount, hostsCount, agentsCount, recentTx] = await Promise.all([
      prisma.user.count(),
      prisma.room.count({ where: { isActive: true } }),
      prisma.hostProfile.count(),
      prisma.agentProfile.count(),
      prisma.walletTransaction.findMany({
        take: 50,
        orderBy: { createdAt: 'desc' },
        include: { user: { select: { uid: true, displayName: true } } },
      }),
    ]);
    res.json({ usersCount, roomsCount, hostsCount, agentsCount, recentTx });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2. البحث عن مستخدم بالـ UID
router.get('/users/:uid', async (req, res) => {
  try {
    const uid = parseInt(req.params.uid, 10);
    if (Number.isNaN(uid)) return res.status(400).json({ error: 'UID غير صالح' });

    const user = await prisma.user.findUnique({
      where: { uid },
      include: {
        activeEntry: true,
        userEntries: { include: { entry: true } },
        hostProfile: { include: { agent: true } },
        agentProfile: true,
        familyMembership: { include: { family: true } },
      },
    });
    if (!user) return res.status(404).json({ error: 'المستخدم غير موجود' });

    const { passwordHash, ...safeUser } = user;
    res.json(safeUser);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 3. حظر أو فك حظر مستخدم بالـ UID
router.post('/users/:uid/ban', async (req, res) => {
  try {
    const uid = parseInt(req.params.uid, 10);
    const { isBanned } = req.body;
    const updated = await prisma.user.update({
      where: { uid },
      data: { isBanned: Boolean(isBanned) },
    });
    res.json({ success: true, uid: updated.uid, isBanned: updated.isBanned });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// 4. إرسال أو خصم عملات / ماسة بالـ UID
router.post('/grant/currency', async (req, res) => {
  try {
    const { uid, currency, amount, note } = req.body;
    if (!['COINS', 'DIAMONDS'].includes(currency)) {
      return res.status(400).json({ error: 'نوع العملة يجب أن يكون COINS أو DIAMONDS' });
    }

    const numAmount = BigInt(amount);
    if (numAmount === 0n) return res.status(400).json({ error: 'أدخل كمية غير الصفر' });

    const updated = await prisma.$transaction(async (tx) => {
      const target = await tx.user.findUnique({ where: { uid: parseInt(uid, 10) } });
      if (!target) throw new Error('المستخدم غير موجود');

      const isCoins = currency === 'COINS';
      const currentBal = isCoins ? target.coins : target.diamonds;
      const newBal = currentBal + numAmount;
      if (newBal < 0n) throw new Error('رصيد المستخدم لا يكفي للخصم');

      const u = await tx.user.update({
        where: { id: target.id },
        data: isCoins ? { coins: newBal } : { diamonds: newBal },
      });

      await tx.walletTransaction.create({
        data: {
          userId: target.id,
          type: isCoins
            ? (numAmount > 0n ? 'ADMIN_GRANT_COINS' : 'ADMIN_DEDUCT_COINS')
            : 'ADMIN_GRANT_DIAMONDS',
          currency,
          amount: numAmount,
          balanceAfter: newBal,
          actorId: req.user.id,
          note: note || 'تحويل من لوحة الأدمن',
        },
      });

      return u;
    });

    const io = req.app.get('io');
    if (io) {
      io.to(`user:${updated.id}`).emit('wallet:updated', {
        coins: updated.coins,
        diamonds: updated.diamonds,
      });
    }

    res.json({ success: true, uid: updated.uid, coins: updated.coins, diamonds: updated.diamonds });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// 5. إرسال VIP لمستخدم بالـ UID
router.post('/grant/vip', async (req, res) => {
  try {
    const { uid, vipLevel, days } = req.body;
    const lvl = parseInt(vipLevel, 10);
    const numDays = parseInt(days || 30, 10);
    if (lvl < 1 || lvl > 10 || numDays <= 0) {
      return res.status(400).json({ error: 'بيانات VIP غير صالحة' });
    }

    const updated = await prisma.$transaction(async (tx) => {
      const target = await tx.user.findUnique({ where: { uid: parseInt(uid, 10) } });
      if (!target) throw new Error('المستخدم غير موجود');

      const now = new Date();
      const baseDate =
        target.vipExpiresAt && target.vipExpiresAt > now && target.vipLevel === lvl
          ? target.vipExpiresAt
          : now;
      const expiresAt = new Date(baseDate.getTime() + numDays * 86400000);

      const u = await tx.user.update({
        where: { id: target.id },
        data: { vipLevel: lvl, vipExpiresAt: expiresAt },
      });

      await tx.vipHistory.create({
        data: {
          userId: target.id,
          vipLevel: lvl,
          days: numDays,
          grantedBy: `ADMIN:${req.user.uid}`,
        },
      });

      await tx.walletTransaction.create({
        data: {
          userId: target.id,
          type: 'ADMIN_GRANT_VIP',
          currency: 'ITEM',
          amount: BigInt(numDays),
          balanceAfter: BigInt(lvl),
          actorId: req.user.id,
          note: `منح VIP ${lvl} لمدة ${numDays} يوم`,
        },
      });

      return u;
    });

    res.json({ success: true, uid: updated.uid, vipLevel: updated.vipLevel, vipExpiresAt: updated.vipExpiresAt });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// 6. إرسال دخولية لمستخدم بالـ UID
router.post('/grant/entry', async (req, res) => {
  try {
    const { uid, entryId, days, autoEquip = true } = req.body;

    const result = await prisma.$transaction(async (tx) => {
      const target = await tx.user.findUnique({ where: { uid: parseInt(uid, 10) } });
      if (!target) throw new Error('المستخدم غير موجود');

      const entry = await tx.entryEffect.findUnique({ where: { id: entryId } });
      if (!entry) throw new Error('الدخولية غير موجودة');

      const numDays = parseInt(days || entry.defaultDays, 10);
      const expiresAt = new Date(Date.now() + numDays * 86400000);

      const userEntry = await tx.userEntry.upsert({
        where: { userId_entryId: { userId: target.id, entryId } },
        update: { expiresAt },
        create: { userId: target.id, entryId, expiresAt },
      });

      if (autoEquip) {
        await tx.user.update({ where: { id: target.id }, data: { activeEntryId: entryId } });
      }

      await tx.walletTransaction.create({
        data: {
          userId: target.id,
          type: 'ADMIN_GRANT_ENTRY',
          currency: 'ITEM',
          amount: BigInt(numDays),
          balanceAfter: 1n,
          referenceId: entryId,
          actorId: req.user.id,
          note: `منح دخولية: ${entry.name} (${numDays} يوم)`,
        },
      });

      return { userEntry, entryName: entry.name, uid: target.uid };
    });

    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// 7. ترقية مستخدم لوكيل أو مضيف + شحن مخزون الوكيل
router.post('/roles/promote', async (req, res) => {
  try {
    const { uid, role, agencyName, agencyCode, agentUid, initialStock } = req.body;
    const user = await prisma.user.findUnique({ where: { uid: parseInt(uid, 10) } });
    if (!user) return res.status(404).json({ error: 'المستخدم غير موجود' });

    await prisma.user.update({ where: { id: user.id }, data: { role } });

    if (role === 'AGENT') {
      const stock = BigInt(initialStock || 0);
      await prisma.agentProfile.upsert({
        where: { userId: user.id },
        update: { isActive: true, coinsStock: { increment: stock } },
        create: {
          userId: user.id,
          agencyName: agencyName || `وكالة ${user.displayName}`,
          agencyCode: agencyCode || `AG${user.uid}`,
          coinsStock: stock,
        },
      });
    } else if (role === 'HOST') {
      let agentId = null;
      if (agentUid) {
        const agUser = await prisma.user.findUnique({
          where: { uid: parseInt(agentUid, 10) },
          include: { agentProfile: true },
        });
        agentId = agUser?.agentProfile?.id || null;
      }
      await prisma.hostProfile.upsert({
        where: { userId: user.id },
        update: { agentId },
        create: { userId: user.id, agentId },
      });
    }

    res.json({ success: true, uid: user.uid, role });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// 8. إدارة الدخوليات والهدايا والفوازير والمهام والغرف والألعاب
router.get('/entries', async (req, res) => res.json(await prisma.entryEffect.findMany({ orderBy: { createdAt: 'desc' } })));
router.post('/entries', async (req, res) => {
  try {
    const { name, previewUrl, animationUrl, priceCoins, defaultDays } = req.body;
    const item = await prisma.entryEffect.create({
      data: {
        name,
        previewUrl: previewUrl || '',
        animationUrl: animationUrl || '',
        priceCoins: BigInt(priceCoins || 1000),
        defaultDays: parseInt(defaultDays || 7, 10),
      },
    });
    res.json(item);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.get('/gifts', async (req, res) => res.json(await prisma.gift.findMany({ orderBy: { priceCoins: 'asc' } })));
router.post('/gifts', async (req, res) => {
  try {
    const { name, iconUrl, animationUrl, priceCoins, rocketPoints, category } = req.body;
    const gift = await prisma.gift.create({
      data: {
        name,
        iconUrl: iconUrl || '🎁',
        animationUrl,
        category: category || 'CLASSIC',
        priceCoins: BigInt(priceCoins || 100),
        rocketPoints: parseInt(rocketPoints || priceCoins || 100, 10),
      },
    });
    res.json(gift);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.get('/riddles', async (req, res) => res.json(await prisma.riddle.findMany()));
router.post('/riddles', async (req, res) => {
  try {
    const { question, answer, acceptedAlts, rewardCoins, durationSec } = req.body;
    const riddle = await prisma.riddle.create({
      data: {
        question,
        answer,
        acceptedAlts: Array.isArray(acceptedAlts) ? acceptedAlts : [],
        rewardCoins: BigInt(rewardCoins || 500),
        durationSec: parseInt(durationSec || 60, 10),
      },
    });
    res.json(riddle);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.get('/tasks', async (req, res) => res.json(await prisma.taskDefinition.findMany()));
router.post('/tasks', async (req, res) => {
  try {
    const { title, description, scope, metric, targetValue, rewardCoins, rewardDiamonds } = req.body;
    const task = await prisma.taskDefinition.create({
      data: {
        title,
        description,
        scope,
        metric,
        targetValue: BigInt(targetValue),
        rewardCoins: BigInt(rewardCoins || 0),
        rewardDiamonds: BigInt(rewardDiamonds || 0),
      },
    });
    res.json(task);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.get('/rooms', async (req, res) => {
  res.json(await prisma.room.findMany({ include: { owner: { select: { uid: true, displayName: true } } } }));
});
router.post('/rooms/:id/toggle', async (req, res) => {
  const room = await prisma.room.findUnique({ where: { id: req.params.id } });
  if (!room) return res.status(404).json({ error: 'الغرفة غير موجودة' });
  const updated = await prisma.room.update({ where: { id: room.id }, data: { isActive: !room.isActive } });
  res.json(updated);
});

module.exports = router;