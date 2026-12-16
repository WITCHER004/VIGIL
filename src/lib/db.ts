import { PrismaClient } from "@prisma/client";
import { createDemoPrismaClient } from "./demo-db";

/**
 * True when no PostgreSQL connection string is configured (or explicitly forced),
 * allowing Vigil to run cleanly in an in-memory trial/demo mode without an external DB.
 */
export const isDemoMode = !process.env.DATABASE_URL?.trim() || process.env.VIGIL_DEMO_MODE === "true";

/**
 * Prisma singleton. In development Next.js hot-reloads modules, which would
 * otherwise open a new connection pool on every edit.
 */
const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

export const db: PrismaClient = isDemoMode
  ? createDemoPrismaClient()
  : (globalForPrisma.prisma ??
    new PrismaClient({
      log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
    }));

if (!isDemoMode && process.env.NODE_ENV !== "production") globalForPrisma.prisma = db;
