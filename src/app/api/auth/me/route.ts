import { NextRequest, NextResponse } from "next/server"
import { requireRole } from "@/lib/auth"
import { findUserById, isSuperAdmin } from "@/lib/user-store"

export async function GET(req: NextRequest) {
  const session = await requireRole(req, "viewer")
  if (session instanceof NextResponse) return session
  return NextResponse.json({ ...session, superAdmin: isSuperAdmin(findUserById(session.id)) })
}
