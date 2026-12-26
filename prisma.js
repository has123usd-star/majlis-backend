const { PrismaClient } = require('@prisma/client');

// تحويل BigInt تلقائياً لأرقام عند الإرجاع في JSON
if (!BigInt.prototype.toJSON) {
  BigInt.prototype.toJSON = function () {
    return Number(this);
  };
}

const globalForPrisma = globalThis;
const prisma = globalForPrisma.__prisma || new PrismaClient();

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.__prisma = prisma;
}

module.exports = prisma;