import { NextResponse } from "next/server"
import { supabase } from "@/lib/supabase"
import { isWeekend, format } from "date-fns"
import { toZonedTime } from "date-fns-tz"
import { hasValidCronSecret, isManuallyForced, unauthorizedResponse } from "@/lib/cron-auth"

export async function POST(req: Request) {
  // 1. 보안: 스케줄러 토큰(CRON_SECRET) 검증
  if (!hasValidCronSecret(req)) {
    return unauthorizedResponse()
  }

  // 2. 주말 체크 (KST 기준) — 관리자가 ?force=1 로 직접 실행한 경우에만 통과
  const today = toZonedTime(new Date(), 'Asia/Seoul')
  if (isWeekend(today) && !isManuallyForced(req)) {
    return NextResponse.json({ success: true, message: "Weekend skipped" })
  }

  const todayStr = format(today, "yyyy-MM-dd")

  // 3. 모든 유저 정보 조회
  const { data: users } = await supabase.from('users').select('*').eq('is_active', true)
  if (!users) return NextResponse.json({ error: "No users found" }, { status: 500 })

  // 4. 오늘의 점검 내역 조회
  const { data: checks } = await supabase
    .from('daily_checks')
    .select('user_id')
    .eq('check_date', todayStr)
    .eq('status', 'completed')

  const checkedUserIds = new Set(checks?.map(c => c.user_id) || [])

  // 5. 오늘의 부재/예외 내역 조회
  const { data: exceptions } = await supabase
    .from('exceptions')
    .select('user_id')
    .lte('start_date', todayStr)
    .gte('end_date', todayStr)

  const exceptionUserIds = new Set(exceptions?.map(e => e.user_id) || [])

  // 6. 미점검 대상자 선별
  const targets = users.filter(u => !checkedUserIds.has(u.id) && !exceptionUserIds.has(u.id))
  
  if (targets.length === 0) {
    return NextResponse.json({ success: true, message: "All users checked." })
  }

  // 8. 대상자들에게 카카오 알림톡(나에게 보내기) 전송
  let sendCount = 0
  const failedUsers = []

  for (const user of targets) {
    if (!user.kakao_refresh_token) {
      failedUsers.push({ name: user.name, reason: "No refresh token" })
      continue
    }

    try {
      const tokenRes = await fetch("https://kauth.kakao.com/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: process.env.KAKAO_CLIENT_ID || "",
          client_secret: process.env.KAKAO_CLIENT_SECRET || "",
          refresh_token: user.kakao_refresh_token
        })
      })

      if (!tokenRes.ok) {
        failedUsers.push({ name: user.name, reason: "Token refresh failed" })
        continue
      }
      
      const tokenData = await tokenRes.json()
      const accessToken = tokenData.access_token

      if (tokenData.refresh_token) {
        await supabase.from('users').update({ kakao_refresh_token: tokenData.refresh_token }).eq('id', user.id)
      }

      const sendRes = await fetch("https://kapi.kakao.com/v2/api/talk/memo/default/send", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${accessToken}`,
          "Content-Type": "application/x-www-form-urlencoded"
        },
        body: new URLSearchParams({
          template_object: JSON.stringify({
            object_type: "text",
            text: `[팀 보안점검 알림]\n${user.name}님, 오늘(${format(today, "MM/dd")}) 보안점검을 아직 완료하지 않으셨습니다!\n\n하단의 버튼을 눌러 점검을 완료해주세요.`,
            link: {
              web_url: process.env.NEXTAUTH_URL || "http://localhost:3000",
              mobile_web_url: process.env.NEXTAUTH_URL || "http://localhost:3000"
            },
            button_title: "보안점검 대시보드 바로가기"
          })
        })
      })

      if (sendRes.ok) {
        sendCount++
      } else {
        failedUsers.push({ name: user.name, reason: "Send API failed" })
      }
    } catch (err) {
      failedUsers.push({ name: user.name, reason: "Network error" })
    }
  }

  return NextResponse.json({ 
    success: true, 
    targets: targets.length, 
    sentCount: sendCount,
    failedUsers
  })
}

// Vercel Cron 은 GET 으로 호출한다
export async function GET(req: Request) {
  return POST(req)
}

// 카카오 발송·캘린더 동기화가 기본 실행 제한(10초)을 넘길 수 있어 여유를 둔다
export const maxDuration = 60
