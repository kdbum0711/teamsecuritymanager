import { NextResponse } from "next/server"
import { getServerSession } from "next-auth"
import { authOptions } from "@/lib/auth"

const BEARER_PREFIX = "Bearer "

// 타이밍 공격을 피하기 위한 상수 시간 문자열 비교
function timingSafeEqual(a: string, b: string) {
  const aBytes = new TextEncoder().encode(a)
  const bBytes = new TextEncoder().encode(b)
  if (aBytes.length !== bBytes.length) return false
  let diff = 0
  for (let i = 0; i < aBytes.length; i++) {
    diff |= aBytes[i] ^ bBytes[i]
  }
  return diff === 0
}

/**
 * 스케줄러(GitHub Actions / Vercel Cron)가 보내는 `Authorization: Bearer <CRON_SECRET>` 검증.
 * CRON_SECRET 이 설정되어 있지 않으면 항상 false (설정 누락 시 열리지 않고 닫히도록 처리).
 */
export function hasValidCronSecret(req: Request) {
  const secret = process.env.CRON_SECRET
  if (!secret) return false
  const header = req.headers.get("authorization") || ""
  if (!header.startsWith(BEARER_PREFIX)) return false
  return timingSafeEqual(header.slice(BEARER_PREFIX.length), secret)
}

/** 웹 화면에서 관리자/보안 담당자가 직접 실행할 때 쓰는 로그인 세션 확인 */
export async function hasManagerSession() {
  const session = await getServerSession(authOptions)
  const role = (session?.user as any)?.role
  return role === "admin" || role === "security"
}

export function unauthorizedResponse() {
  return NextResponse.json({ error: "Unauthorized" }, { status: 403 })
}

/**
 * 주말 수동 실행 허용 여부.
 * 자동 스케줄은 주말에 스킵하지만, 밀린 금요일 알림을 관리자가 직접 돌릴 때는 `?force=1` 로 통과시킨다.
 */
export function isManuallyForced(req: Request) {
  const url = new URL(req.url)
  const force = url.searchParams.get("force")
  return force === "1" || force === "true"
}
