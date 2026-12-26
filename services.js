const prisma = require('./prisma');

// ==================== 1. المهام الفردية ومهام العائلة ====================

function getDailyKey() {
  return new Date().toISOString().slice(0, 10); // YYYY-MM-DD
}

function getFamilyKey() {
  const d = new Date();
  const onejan = new Date(d.getFullYear(), 0, 1);
  const week = Math.ceil((((d - onejan) / 86400000) + onejan.getDay() + 1) / 7);
  return `${d.getFullYear()}-W${String(week).padStart(2, '0')}`;
}

async function incrementTaskMetric(tx, userId, metric, deltaValue) {
  const delta = BigInt(deltaValue);
  if (delta <= 0n) return;

  const dailyKey = getDailyKey();
  const familyKey = getFamilyKey();

  // تحديث المهام الفردية اليومية
  const userTasks = await tx.taskDefinition.findMany({
    where: { scope: 'DAILY_USER', metric, isActive: true },
  });

  for (const task of userTasks) {
    await tx.userTaskProgress.upsert({
      where: { userId_taskId_periodKey: { userId, taskId: task.id, periodKey: dailyKey } },
      update: { currentValue: { increment: delta } },
      create: { userId, taskId: task.id, periodKey: dailyKey, currentValue: delta },
    });
  }

  // تحديث مهام العائلة إذا كان المستخدم منضماً لعائلة
  const membership = await tx.familyMember.findUnique({ where: { userId } });
  if (!membership) return;

  await tx.familyMember.update({
    where: { id: membership.id },
    data: { contribution: { increment: delta } },
  });

  const expGain = delta / 10n > 0n ? delta / 10n : 1n;
  await tx.family.update({
    where: { id: membership.familyId },
    data: { exp: { increment: expGain } },
  });

  const familyTasks = await tx.taskDefinition.findMany({
    where: { scope: 'FAMILY', metric, isActive: true },
  });

  for (const task of familyTasks) {
    await tx.familyTaskProgress.upsert({
      where: {
        familyId_taskId_periodKey: {
          familyId: membership.familyId,
          taskId: task.id,
          periodKey: familyKey,
        },
      },
      update: { currentValue: { increment: delta } },
      create: {
        familyId: membership.familyId,
        taskId: task.id,
        periodKey: familyKey,
        currentValue: delta,
        claimedByIds: [],
      },
    });
  }
}

// ==================== 2. صاروخ الغرفة (3 مستويات + توزيع الجوائز) ====================

async function getOrCreateActiveRocket(tx, roomId) {
  let rocket = await tx.roomRocket.findFirst({
    where: { roomId, status: 'CHARGING' },
    orderBy: { cycleNumber: 'desc' },
  });

  if (!rocket) {
    const last = await tx.roomRocket.findFirst({
      where: { roomId },
      orderBy: { cycleNumber: 'desc' },
    });
    rocket = await tx.roomRocket.create({
      data: {
        roomId,
        cycleNumber: (last?.cycleNumber || 0) + 1,
        level: 1,
        currentPoints: 0n,
        targetPoints: 5000n,
        rewardPool: 2500n,
        status: 'CHARGING',
      },
    });
  }
  return rocket;
}

async function addRocketFuel(tx, { roomId, userId, coinsSpent, pointsAdded }) {
  const rocket = await getOrCreateActiveRocket(tx, roomId);
  const pts = BigInt(pointsAdded);
  const poolAdd = (BigInt(coinsSpent) * 15n) / 100n; // 15% يضاف لصندوق الانطلاق

  await tx.rocketContribution.create({
    data: {
      rocketId: rocket.id,
      userId,
      coinsSpent: BigInt(coinsSpent),
      pointsAdded: pts,
    },
  });

  let newPoints = rocket.currentPoints + pts;
  let newLevel = rocket.level;
  let newTarget = rocket.targetPoints;
  const newPool = rocket.rewardPool + poolAdd;
  let launched = false;
  const drops = [];

  while (newPoints >= newTarget) {
    if (newLevel < 3) {
      newPoints -= newTarget;
      newLevel += 1;
      newTarget = BigInt(newLevel * 7500);
    } else {
      launched = true;
      break;
    }
  }

  if (launched) {
    const contributions = await tx.rocketContribution.findMany({
      where: { rocketId: rocket.id },
    });

    const byUser = new Map();
    let totalContrib = 0n;
    for (const c of contributions) {
      totalContrib += c.pointsAdded;
      byUser.set(c.userId, (byUser.get(c.userId) || 0n) + c.pointsAdded);
    }

    if (totalContrib > 0n) {
      for (const [uidKey, userPts] of byUser.entries()) {
        const share = (newPool * userPts) / totalContrib;
        if (share <= 0n) continue;

        const updatedUser = await tx.user.update({
          where: { id: uidKey },
          data: { coins: { increment: share } },
        });

        await tx.rocketRewardDrop.create({
          data: { rocketId: rocket.id, userId: uidKey, coinsWon: share },
        });

        await tx.walletTransaction.create({
          data: {
            userId: uidKey,
            type: 'ROCKET_REWARD',
            currency: 'COINS',
            amount: share,
            balanceAfter: updatedUser.coins,
            referenceId: rocket.id,
            note: `جائزة انطلاق صاروخ الغرفة #${rocket.cycleNumber}`,
          },
        });

        drops.push({ userId: uidKey, displayName: updatedUser.displayName, coinsWon: share });
      }
    }
  }

  const updatedRocket = await tx.roomRocket.update({
    where: { id: rocket.id },
    data: {
      currentPoints: newPoints,
      level: newLevel,
      targetPoints: newTarget,
      rewardPool: newPool,
      status: launched ? 'LAUNCHED' : 'CHARGING',
      launchedAt: launched ? new Date() : null,
    },
  });

  const nextRocket = launched ? await getOrCreateActiveRocket(tx, roomId) : null;
  return { rocket: updatedRocket, launched, drops, nextRocket };
}

// ==================== 3. منطق الهدايا ====================

async function sendGift({ senderId, receiverUid, giftId, quantity = 1, roomId = null }) {
  const qty = Math.max(1, parseInt(quantity, 10));

  return prisma.$transaction(async (tx) => {
    const [sender, receiver, gift] = await Promise.all([
      tx.user.findUnique({ where: { id: senderId } }),
      tx.user.findUnique({ where: { uid: parseInt(receiverUid, 10) } }),
      tx.gift.findUnique({ where: { id: giftId } }),
    ]);

    if (!sender || !receiver) throw new Error('المرسل أو المستلم غير موجود');
    if (!gift || !gift.isActive) throw new Error('الهدية غير متاحة');

    const totalCoins = gift.priceCoins * BigInt(qty);
    if (sender.coins < totalCoins) throw new Error('رصيد العملات غير كافٍ');

    const receiverDiamonds = BigInt(Math.floor(Number(totalCoins) * gift.receiverDiamondPct));

    const updatedSender = await tx.user.update({
      where: { id: sender.id },
      data: { coins: { decrement: totalCoins }, wealthExp: { increment: totalCoins } },
    });

    const updatedReceiver = await tx.user.update({
      where: { id: receiver.id },
      data: { diamonds: { increment: receiverDiamonds }, charmExp: { increment: receiverDiamonds } },
    });

    await tx.hostProfile.updateMany({
      where: { userId: receiver.id },
      data: { currentMonthDiamonds: { increment: receiverDiamonds } },
    });

    const giftLog = await tx.giftLog.create({
      data: {
        giftId: gift.id,
        senderId: sender.id,
        receiverId: receiver.id,
        roomId,
        quantity: qty,
        totalCoins,
        receiverDiamonds,
      },
    });

    await tx.walletTransaction.createMany({
      data: [
        {
          userId: sender.id,
          type: 'GIFT_SENT',
          currency: 'COINS',
          amount: -totalCoins,
          balanceAfter: updatedSender.coins,
          referenceId: giftLog.id,
          note: `إرسال ${qty}x ${gift.name} إلى ${receiver.displayName}`,
        },
        {
          userId: receiver.id,
          type: 'GIFT_RECEIVED',
          currency: 'DIAMONDS',
          amount: receiverDiamonds,
          balanceAfter: updatedReceiver.diamonds,
          referenceId: giftLog.id,
          note: `استلام ${qty}x ${gift.name} من ${sender.displayName}`,
        },
      ],
    });

    let rocketResult = null;
    if (roomId) {
      const rocketPts = BigInt(gift.rocketPoints) * BigInt(qty);
      rocketResult = await addRocketFuel(tx, {
        roomId,
        userId: sender.id,
        coinsSpent: totalCoins,
        pointsAdded: rocketPts,
      });
      await incrementTaskMetric(tx, sender.id, 'ROCKET_CONTRIBUTE', rocketPts);
    }

    await incrementTaskMetric(tx, sender.id, 'SEND_GIFTS_COINS', totalCoins);
    await incrementTaskMetric(tx, receiver.id, 'RECEIVE_DIAMONDS', receiverDiamonds);

    return {
      giftLog,
      gift,
      sender: { id: sender.id, uid: sender.uid, displayName: sender.displayName, coins: updatedSender.coins },
      receiver: { id: receiver.id, uid: receiver.uid, displayName: receiver.displayName, diamonds: updatedReceiver.diamonds },
      rocketResult,
    };
  });
}

// ==================== 4. منطق الفوازير ====================

function normalizeArabic(text) {
  return String(text || '')
    .trim()
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/\s+/g, ' ');
}

async function startRiddleInRoom(roomId, riddleId = null, maxWinners = 1) {
  const active = await prisma.roomRiddleSession.findFirst({
    where: { roomId, status: 'ACTIVE', expiresAt: { gt: new Date() } },
  });
  if (active) throw new Error('توجد فزورة نشطة حالياً في الغرفة');

  let riddle;
  if (riddleId) {
    riddle = await prisma.riddle.findUnique({ where: { id: riddleId } });
  } else {
    const all = await prisma.riddle.findMany({ where: { isActive: true } });
    if (all.length === 0) throw new Error('لا توجد فوازير مضافة في لوحة التحكم');
    riddle = all[Math.floor(Math.random() * all.length)];
  }
  if (!riddle) throw new Error('الفزورة غير موجودة');

  const expiresAt = new Date(Date.now() + riddle.durationSec * 1000);
  return prisma.roomRiddleSession.create({
    data: { roomId, riddleId: riddle.id, maxWinners, expiresAt },
    include: { riddle: { select: { id: true, question: true, rewardCoins: true, durationSec: true } } },
  });
}

async function submitRiddleAnswer({ sessionId, userId, answer }) {
  return prisma.$transaction(async (tx) => {
    const session = await tx.roomRiddleSession.findUnique({
      where: { id: sessionId },
      include: { riddle: true },
    });

    if (!session || session.status !== 'ACTIVE') throw new Error('انتهت هذه الفزورة');
    if (new Date() > session.expiresAt) {
      await tx.roomRiddleSession.update({ where: { id: session.id }, data: { status: 'EXPIRED' } });
      throw new Error('انتهى وقت الفزورة');
    }

    const normSubmitted = normalizeArabic(answer);
    const validAnswers = [session.riddle.answer, ...(session.riddle.acceptedAlts || [])].map(normalizeArabic);
    const isCorrect = validAnswers.includes(normSubmitted);

    if (!isCorrect) {
      await tx.riddleAttempt.create({
        data: { sessionId: session.id, userId, submitted: answer, isCorrect: false },
      });
      return { isCorrect: false, rewardWon: 0 };
    }

    const alreadyWon = await tx.riddleAttempt.findFirst({
      where: { sessionId: session.id, userId, isCorrect: true },
    });
    if (alreadyWon) throw new Error('لقد فزت بهذه الفزورة بالفعل');

    const reward = session.riddle.rewardCoins;
    const updatedUser = await tx.user.update({
      where: { id: userId },
      data: { coins: { increment: reward } },
    });

    await tx.riddleAttempt.create({
      data: { sessionId: session.id, userId, submitted: answer, isCorrect: true, rewardWon: reward },
    });

    await tx.walletTransaction.create({
      data: {
        userId,
        type: 'RIDDLE_REWARD',
        currency: 'COINS',
        amount: reward,
        balanceAfter: updatedUser.coins,
        referenceId: session.id,
        note: 'جائزة حل فزورة الغرفة',
      },
    });

    const newWinners = session.winnersCount + 1;
    const finished = newWinners >= session.maxWinners;

    await tx.roomRiddleSession.update({
      where: { id: session.id },
      data: { winnersCount: newWinners, status: finished ? 'FINISHED' : 'ACTIVE' },
    });

    await incrementTaskMetric(tx, userId, 'SOLVE_RIDDLES', 1);

    return {
      isCorrect: true,
      finished,
      rewardWon: reward,
      winner: { id: updatedUser.id, uid: updatedUser.uid, displayName: updatedUser.displayName },
      newCoins: updatedUser.coins,
    };
  });
}

// ==================== 5. الألعاب + مردود الألعاب ====================

async function playGame({ userId, gameCode, betCoins }) {
  const bet = BigInt(betCoins);
  if (bet <= 0n) throw new Error('قيمة الرهان غير صالحة');

  return prisma.$transaction(async (tx) => {
    const [user, game] = await Promise.all([
      tx.user.findUnique({ where: { id: userId } }),
      tx.game.findUnique({ where: { code: gameCode } }),
    ]);

    if (!user) throw new Error('المستخدم غير موجود');
    if (!game || !game.isActive) throw new Error('اللعبة غير متاحة');
    if (bet < game.minBet || bet > game.maxBet) {
      throw new Error(`الرهان يجب أن يكون بين ${game.minBet} و ${game.maxBet}`);
    }
    if (user.coins < bet) throw new Error('رصيد العملات غير كافٍ');

    let vipRebate = 0;
    if (user.vipLevel > 0 && user.vipExpiresAt && user.vipExpiresAt > new Date()) {
      const tier = await tx.vipTier.findUnique({ where: { level: user.vipLevel } });
      vipRebate = tier?.gameRebatePct || (user.vipLevel * 0.005);
    }

    const totalRebatePct = game.baseRebatePct + vipRebate;
    const rebateCoins = BigInt(Math.floor(Number(bet) * totalRebatePct));

    const roll = Math.random();
    let multiplier = 0;
    let outcomeLabel = 'MISS';

    if (roll > 0.97) {
      multiplier = 8;
      outcomeLabel = 'JACKPOT';
    } else if (roll > 0.85) {
      multiplier = 3;
      outcomeLabel = 'BIG_WIN';
    } else if (roll > 0.52) {
      multiplier = 1.5;
      outcomeLabel = 'WIN';
    }

    const winCoins = BigInt(Math.floor(Number(bet) * multiplier));
    const newCoins = user.coins - bet + winCoins + rebateCoins;

    await tx.user.update({ where: { id: user.id }, data: { coins: newCoins } });

    const session = await tx.gameSession.create({
      data: { gameId: game.id, userId: user.id, betCoins: bet, winCoins, multiplier, rebateCoins },
    });

    const txLogs = [
      {
        userId: user.id,
        type: 'GAME_BET',
        currency: 'COINS',
        amount: -bet,
        balanceAfter: user.coins - bet,
        referenceId: session.id,
        note: `رهان لعبة ${game.name}`,
      },
    ];

    if (winCoins > 0n) {
      txLogs.push({
        userId: user.id,
        type: 'GAME_WIN',
        currency: 'COINS',
        amount: winCoins,
        balanceAfter: user.coins - bet + winCoins,
        referenceId: session.id,
        note: `فوز x${multiplier} في ${game.name}`,
      });
    }

    if (rebateCoins > 0n) {
      txLogs.push({
        userId: user.id,
        type: 'GAME_REBATE',
        currency: 'COINS',
        amount: rebateCoins,
        balanceAfter: newCoins,
        referenceId: session.id,
        note: `مردود ألعاب (${(totalRebatePct * 100).toFixed(1)}%)`,
      });
    }

    await tx.walletTransaction.createMany({ data: txLogs });
    await incrementTaskMetric(tx, user.id, 'PLAY_GAMES_COINS', bet);

    return {
      sessionId: session.id,
      outcomeLabel,
      multiplier,
      betCoins: bet,
      winCoins,
      rebateCoins,
      rebatePct: totalRebatePct,
      newCoins,
    };
  });
}

// ==================== 6. هدية أول شحنة للمضيف ====================

async function handleFirstChargeBonus(tx, targetUser, chargedCoins) {
  if (targetUser.hasRechargedBefore) return null;

  await tx.user.update({
    where: { id: targetUser.id },
    data: { hasRechargedBefore: true, firstChargeAt: new Date() },
  });

  const hostProfile = await tx.hostProfile.findUnique({ where: { userId: targetUser.id } });
  if (!hostProfile || hostProfile.firstChargeBonusClaimed) return null;

  const rawBonus = (BigInt(chargedCoins) * 25n) / 100n;
  const bonusAmount = rawBonus > 25000n ? 25000n : rawBonus;
  if (bonusAmount <= 0n) return null;

  const updatedHost = await tx.user.update({
    where: { id: targetUser.id },
    data: { coins: { increment: bonusAmount } },
  });

  await tx.hostProfile.update({
    where: { id: hostProfile.id },
    data: { firstChargeBonusClaimed: true, firstChargeBonusAmount: bonusAmount },
  });

  await tx.walletTransaction.create({
    data: {
      userId: targetUser.id,
      type: 'FIRST_CHARGE_HOST_BONUS',
      currency: 'COINS',
      amount: bonusAmount,
      balanceAfter: updatedHost.coins,
      note: 'هدية أول شحنة للمضيف (25%)',
    },
  });

  return bonusAmount;
}

module.exports = {
  getDailyKey,
  getFamilyKey,
  incrementTaskMetric,
  getOrCreateActiveRocket,
  addRocketFuel,
  sendGift,
  startRiddleInRoom,
  submitRiddleAnswer,
  playGame,
  handleFirstChargeBonus,
};