const express = require('express');
const prisma = require('./prisma');
const { requireAuth } = require('./auth');
const {
  getDailyKey,
  getFamilyKey,
  getOrCreateActiveRocket,
  addRocketFuel,
  sendGift,
  startRiddleInRoom,
  submitRiddleAnswer,
  playGame,
  handleFirstChargeBonus,
} = require('./services');

const router = express.Router();
router.use(requireAuth);

// ==================== 1. الغرف والمايكات ====================

router.get('/rooms', async (req, res) => {
  try {
    const rooms = await prisma.room.findMany({
      where: { isActive: true },
      include: {
        owner: { select: { uid: true, displayName: true, avatarUrl: true } },
        family: { select: { name: true, tag: true } },
      },
      orderBy: { onlineCount: 'desc' },
    });
    res.json(rooms);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/rooms', async (req, res) => {
  try {
    const { title, category } = req.body;
    if (!title || !String(title).trim()) {
      return res.status(400).json({ error: 'اكتب اسم الغرفة' });
    }

    const last = await prisma.room.findFirst({ orderBy: { roomNumber: 'desc' } });
    const roomNumber = (last?.roomNumber || 1000) + 1;

    const room = await prisma.room.create({
      data: {
        roomNumber,
        title: String(title).trim(),
        category: category || 'CHAT',
        ownerId: req.user.id,
        mics: {
          create: Array.from({ length: 9 }, (_, i) => ({ seatIndex: i, status: 'OPEN' })),
        },
      },
      include: { mics: true },
    });

    res.json(room);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.get('/rooms/:roomId', async (req, res) => {
  try {
    const room = await prisma.room.findUnique({
      where: { id: req.params.roomId },
      include: {
        owner: { select: { id: true, uid: true, displayName: true, avatarUrl: true } },
        mics: {
          orderBy: { seatIndex: 'asc' },
          include: {
            user: {
              select: { id: true, uid: true, displayName: true, avatarUrl: true, vipLevel: true },
            },
          },
        },
      },
    });
    if (!room) return res.status(404).json({ error: 'الغرفة غير موجودة' });

    const rocket = await prisma.$transaction((tx) => getOrCreateActiveRocket(tx, room.id));
    const activeRiddle = await prisma.roomRiddleSession.findFirst({
      where: { roomId: room.id, status: 'ACTIVE', expiresAt: { gt: new Date() } },
      include: { riddle: { select: { question: true, rewardCoins: true } } },
    });

    res.json({ room, rocket, activeRiddle });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/rooms/:roomId/mic', async (req, res) => {
  try {
    const { seatIndex, action } = req.body; // 'TAKE' | 'LEAVE'
    const roomId = req.params.roomId;

    if (action === 'LEAVE') {
      await prisma.roomMic.updateMany({
        where: { roomId, userId: req.user.id },
        data: { userId: null, status: 'OPEN', seatedAt: null },
      });
    } else {
      await prisma.roomMic.updateMany({
        where: { userId: req.user.id },
        data: { userId: null, status: 'OPEN', seatedAt: null },
      });

      const mic = await prisma.roomMic.findUnique({
        where: { roomId_seatIndex: { roomId, seatIndex: parseInt(seatIndex, 10) } },
      });
      if (!mic || mic.status !== 'OPEN') {
        return res.status(400).json({ error: 'هذا المايك غير متاح حالياً' });
      }

      await prisma.roomMic.update({
        where: { id: mic.id },
        data: { userId: req.user.id, status: 'OCCUPIED', seatedAt: new Date() },
      });
    }

    const mics = await prisma.roomMic.findMany({
      where: { roomId },
      orderBy: { seatIndex: 'asc' },
      include: {
        user: { select: { id: true, uid: true, displayName: true, avatarUrl: true, vipLevel: true } },
      },
    });

    const io = req.app.get('io');
    if (io) io.to(`room:${roomId}`).emit('room:mics_updated', mics);

    res.json(mics);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ==================== 2. الهدايا ====================

router.get('/gifts', async (req, res) => {
  res.json(await prisma.gift.findMany({ where: { isActive: true }, orderBy: { priceCoins: 'asc' } }));
});

router.post('/gifts/send', async (req, res) => {
  try {
    const { receiverUid, giftId, quantity, roomId } = req.body;
    const result = await sendGift({ senderId: req.user.id, receiverUid, giftId, quantity, roomId });

    const io = req.app.get('io');
    if (io && roomId) {
      io.to(`room:${roomId}`).emit('room:gift_sent', {
        sender: result.sender,
        receiver: result.receiver,
        gift: result.gift,
        quantity: quantity || 1,
      });
      if (result.rocketResult) {
        io.to(`room:${roomId}`).emit('room:rocket_updated', result.rocketResult);
      }
    }

    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ==================== 3. صاروخ الغرفة ====================

router.post('/rooms/:roomId/rocket/boost', async (req, res) => {
  try {
    const coins = BigInt(req.body.coins || 100);
    if (coins <= 0n) return res.status(400).json({ error: 'قيمة غير صالحة' });

    const result = await prisma.$transaction(async (tx) => {
      const user = await tx.user.findUnique({ where: { id: req.user.id } });
      if (user.coins < coins) throw new Error('رصيد العملات غير كافٍ');

      const updated = await tx.user.update({
        where: { id: user.id },
        data: { coins: { decrement: coins } },
      });

      await tx.walletTransaction.create({
        data: {
          userId: user.id,
          type: 'ROCKET_CONTRIBUTION',
          currency: 'COINS',
          amount: -coins,
          balanceAfter: updated.coins,
          note: 'وقود مباشر لصاروخ الغرفة',
        },
      });

      return addRocketFuel(tx, {
        roomId: req.params.roomId,
        userId: user.id,
        coinsSpent: coins,
        pointsAdded: coins,
      });
    });

    const io = req.app.get('io');
    if (io) io.to(`room:${req.params.roomId}`).emit('room:rocket_updated', result);

    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ==================== 4. الفوازير ====================

router.post('/rooms/:roomId/riddles/start', async (req, res) => {
  try {
    const session = await startRiddleInRoom(req.params.roomId, req.body.riddleId, req.body.maxWinners || 1);
    const io = req.app.get('io');
    if (io) io.to(`room:${req.params.roomId}`).emit('room:riddle_started', session);
    res.json(session);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/riddles/:sessionId/answer', async (req, res) => {
  try {
    const result = await submitRiddleAnswer({
      sessionId: req.params.sessionId,
      userId: req.user.id,
      answer: req.body.answer,
    });
    const io = req.app.get('io');
    if (io && result.isCorrect && req.body.roomId) {
      io.to(`room:${req.body.roomId}`).emit('room:riddle_won', result);
    }
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ==================== 5. الألعاب والمردود ====================

router.get('/games', async (req, res) => {
  res.json(await prisma.game.findMany({ where: { isActive: true } }));
});

router.post('/games/:code/play', async (req, res) => {
  try {
    const result = await playGame({
      userId: req.user.id,
      gameCode: req.params.code,
      betCoins: req.body.betCoins,
    });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ==================== 6. العائلات والمهام ====================

router.get('/families', async (req, res) => {
  res.json(await prisma.family.findMany({ include: { _count: { select: { members: true } } }, orderBy: { exp: 'desc' } }));
});

router.post('/families', async (req, res) => {
  try {
    const { name, tag } = req.body;
    const existing = await prisma.familyMember.findUnique({ where: { userId: req.user.id } });
    if (existing) return res.status(400).json({ error: 'أنت منضم لعائلة بالفعل' });

    const family = await prisma.family.create({
      data: {
        name,
        tag,
        members: { create: { userId: req.user.id, role: 'LEADER' } },
      },
    });
    res.json(family);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/families/:familyId/join', async (req, res) => {
  try {
    const existing = await prisma.familyMember.findUnique({ where: { userId: req.user.id } });
    if (existing) return res.status(400).json({ error: 'أنت منضم لعائلة بالفعل' });

    const member = await prisma.familyMember.create({
      data: { familyId: req.params.familyId, userId: req.user.id, role: 'MEMBER' },
    });
    res.json(member);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.get('/tasks', async (req, res) => {
  try {
    const dailyKey = getDailyKey();
    const familyKey = getFamilyKey();

    const [defs, userProg, membership] = await Promise.all([
      prisma.taskDefinition.findMany({ where: { isActive: true } }),
      prisma.userTaskProgress.findMany({ where: { userId: req.user.id, periodKey: dailyKey } }),
      prisma.familyMember.findUnique({ where: { userId: req.user.id }, include: { family: true } }),
    ]);

    let familyProg = [];
    if (membership) {
      familyProg = await prisma.familyTaskProgress.findMany({
        where: { familyId: membership.familyId, periodKey: familyKey },
      });
    }

    const dailyTasks = defs
      .filter((d) => d.scope === 'DAILY_USER')
      .map((d) => {
        const p = userProg.find((x) => x.taskId === d.id);
        return { ...d, currentValue: p?.currentValue || 0, isClaimed: p?.isClaimed || false };
      });

    const familyTasks = defs
      .filter((d) => d.scope === 'FAMILY')
      .map((d) => {
        const p = familyProg.find((x) => x.taskId === d.id);
        return {
          ...d,
          currentValue: p?.currentValue || 0,
          isClaimed: p ? p.claimedByIds.includes(req.user.id) : false,
        };
      });

    res.json({ dailyTasks, familyTasks, family: membership?.family || null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/tasks/:taskId/claim', async (req, res) => {
  try {
    const task = await prisma.taskDefinition.findUnique({ where: { id: req.params.taskId } });
    if (!task) throw new Error('المهمة غير موجودة');

    const result = await prisma.$transaction(async (tx) => {
      if (task.scope === 'DAILY_USER') {
        const key = getDailyKey();
        const prog = await tx.userTaskProgress.findUnique({
          where: { userId_taskId_periodKey: { userId: req.user.id, taskId: task.id, periodKey: key } },
        });
        if (!prog || prog.currentValue < task.targetValue) throw new Error('لم يكتمل الهدف بعد');
        if (prog.isClaimed) throw new Error('تم استلام المكافأة مسبقاً');

        await tx.userTaskProgress.update({ where: { id: prog.id }, data: { isClaimed: true } });
      } else {
        const mem = await tx.familyMember.findUnique({ where: { userId: req.user.id } });
        if (!mem) throw new Error('يجب الانضمام لعائلة أولاً');

        const key = getFamilyKey();
        const prog = await tx.familyTaskProgress.findUnique({
          where: { familyId_taskId_periodKey: { familyId: mem.familyId, taskId: task.id, periodKey: key } },
        });
        if (!prog || prog.currentValue < task.targetValue) throw new Error('لم يكتمل هدف العائلة بعد');
        if (prog.claimedByIds.includes(req.user.id)) throw new Error('استلمت مكافأتك بالفعل');

        await tx.familyTaskProgress.update({
          where: { id: prog.id },
          data: { claimedByIds: { push: req.user.id } },
        });
      }

      const updated = await tx.user.update({
        where: { id: req.user.id },
        data: {
          coins: { increment: task.rewardCoins },
          diamonds: { increment: task.rewardDiamonds },
        },
      });

      await tx.walletTransaction.create({
        data: {
          userId: req.user.id,
          type: task.scope === 'DAILY_USER' ? 'TASK_REWARD' : 'FAMILY_TASK_REWARD',
          currency: 'COINS',
          amount: task.rewardCoins,
          balanceAfter: updated.coins,
          referenceId: task.id,
          note: `مكافأة مهمة: ${task.title}`,
        },
      });

      return updated;
    });

    res.json({ success: true, coins: result.coins, diamonds: result.diamonds });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ==================== 7. شحن الوكيل + هدية أول شحنة للمضيف ====================

router.post('/agent/recharge', async (req, res) => {
  try {
    const { targetUid, coinsAmount } = req.body;
    const amount = BigInt(coinsAmount);
    if (amount <= 0n) return res.status(400).json({ error: 'قيمة غير صالحة' });

    const result = await prisma.$transaction(async (tx) => {
      const agent = await tx.agentProfile.findUnique({ where: { userId: req.user.id } });
      if (!agent || !agent.isActive) throw new Error('حسابك ليس وكيلاً نشطاً');
      if (agent.coinsStock < amount) throw new Error('رصيد الوكالة غير كافٍ');

      const target = await tx.user.findUnique({ where: { uid: parseInt(targetUid, 10) } });
      if (!target) throw new Error('المستخدم غير موجود');

      await tx.agentProfile.update({
        where: { id: agent.id },
        data: { coinsStock: { decrement: amount } },
      });

      const updatedTarget = await tx.user.update({
        where: { id: target.id },
        data: { coins: { increment: amount } },
      });

      const isFirst = !target.hasRechargedBefore;
      await tx.agentRechargeLog.create({
        data: { agentId: agent.id, targetUserId: target.id, coinsAmount: amount, isFirstCharge: isFirst },
      });

      await tx.walletTransaction.create({
        data: {
          userId: target.id,
          type: 'AGENT_RECHARGE',
          currency: 'COINS',
          amount,
          balanceAfter: updatedTarget.coins,
          actorId: req.user.id,
          note: `شحن من الوكيل ${agent.agencyName}`,
        },
      });

      const hostBonus = await handleFirstChargeBonus(tx, target, amount);
      return { updatedTarget, hostBonus };
    });

    const io = req.app.get('io');
    if (io) {
      io.to(`user:${result.updatedTarget.id}`).emit('wallet:updated', {
        coins: result.updatedTarget.coins + (result.hostBonus || 0n),
      });
    }

    res.json({ success: true, hostBonus: result.hostBonus || 0 });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ==================== 8. المحفظة وسجل التحويلات ====================

router.get('/wallet/transactions', async (req, res) => {
  const logs = await prisma.walletTransaction.findMany({
    where: { userId: req.user.id },
    orderBy: { createdAt: 'desc' },
    take: 50,
  });
  res.json(logs);
});

module.exports = router;