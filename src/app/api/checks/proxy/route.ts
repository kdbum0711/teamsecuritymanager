import { NextResponse } from "next/server"
import { getServerSession } from "next-auth"
import { authOptions } from "@/lib/auth"
import { supabase } from "@/lib/supabase"
import { format } from "date-fns"
import { toZonedTime } from "date-fns-tz"

export async function POST(req: Request) {
  const session = await getServerSession(authOptions)
  if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })

  const { targetUserId } = await req.json()
  if (!targetUserId) return NextResponse.json({ error: "Target user ID required" }, { status: 400 })

  const today = format(toZonedTime(new Date(), 'Asia/Seoul'), "yyyy-MM-dd")
  const kakaoId = (session.user as any).kakao_id

  // 1. 대리 점검자(현재 로그인 유저) 정보 조회
  const { data: currentUser } = await supabase.from('users').select('id, name').eq('kakao_id', kakaoId).single()
  if (!currentUser) return NextResponse.json({ error: "Current user not found" }, { status: 404 })

  // 2. 미점검 대상자 정보 조회
  const { data: targetUser } = await supabase.from('users').select('*').eq('id', targetUserId).single()
  if (!targetUser) return NextResponse.json({ error: "Target user not found" }, { status: 404 })

  // 3. 점검 내역 등록/업데이트 (checked_by를 currentUser.id로 설정)
  const { data: existing } = await supabase
    .from('daily_checks')
    .select('id')
    .eq('user_id', targetUser.id)
    .eq('check_date', today)
    .maybeSingle()

  if (existing) {
    const { error } = await supabase.from('daily_checks').update({
      status: 'completed',
      checked_at: new Date().toISOString(),
      checked_by: currentUser.id
    }).eq('id', existing.id)
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  } else {
    const { error } = await supabase.from('daily_checks').insert({
      user_id: targetUser.id,
      check_date: today,
      status: 'completed',
      checked_at: new Date().toISOString(),
      checked_by: currentUser.id
    })
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  }

  // 4. 대상자에게 대리 점검 알림톡(나에게 보내기) 발송
  if (targetUser.kakao_refresh_token) {
    try {
      const tokenRes = await fetch("https://kauth.kakao.com/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: process.env.KAKAO_CLIENT_ID || "",
          client_secret: process.env.KAKAO_CLIENT_SECRET || "",
          refresh_token: targetUser.kakao_refresh_token
        })
      })

      if (tokenRes.ok) {
        const tokenData = await tokenRes.json()
        const accessToken = tokenData.access_token

        if (tokenData.refresh_token) {
          await supabase.from('users').update({ kakao_refresh_token: tokenData.refresh_token }).eq('id', targetUser.id)
        }

        await fetch("https://kapi.kakao.com/v2/api/talk/memo/default/send", {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${accessToken}`,
            "Content-Type": "application/x-www-form-urlencoded"
          },
          body: new URLSearchParams({
            template_object: JSON.stringify({
              object_type: "text",
              text: `[팀 보안점검 알림]\n${currentUser.name}님이 ${targetUser.name}님의 보안점검을 대신 완료 처리했습니다.\n\n다음부터는 잊지 말고 직접 점검해 주세요!`,
              link: {
                web_url: process.env.NEXTAUTH_URL || "http://localhost:3000",
                mobile_web_url: process.env.NEXTAUTH_URL || "http://localhost:3000"
              },
              button_title: "대시보드 바로가기"
            })
          })
        })
      }
    } catch (err) {
      console.error("Failed to send proxy check notification", err)
    }
  }

  return NextResponse.json({ success: true })
}
